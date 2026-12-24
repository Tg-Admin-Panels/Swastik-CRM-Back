import logger from '../config/logger.js';
import { saveLeadEvent, processLeadInbox } from '../services/metaLeadInbox.js';
import Lead from '../models/Lead.js';
import { applyAutoAssign } from '../services/assignmentService.js';
import { logActivity } from '../services/activityService.js';
import { categoryForService } from '../config/eyeCare.js';
import Activity from '../models/Activity.js';
import { normalisePhone } from '../utils/phone.js';
import { isPlausiblePhone, HONEYPOT_FIELD } from '../middlewares/webhookGuard.js';
import { sendSuccess, sendError } from '../utils/responseFormatter.js';
import { ForbiddenError, BadRequestError } from '../utils/errorHandler.js';

// 1. GET /webhook/meta - Verification endpoint called by Meta Developer Portal Setup
export const verifyWebhook = (req, res, next) => {
  try {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    const localVerifyToken = process.env.META_VERIFY_TOKEN || 'bhakti_verify';

    logger.info(`webhookController: Received Meta webhook verification request.`);
    logger.debug(`Params - Mode: ${mode}, Token: ${token}, Challenge: ${challenge}`);

    if (mode && token) {
      if (mode === 'subscribe' && token === localVerifyToken) {
        logger.info('✅ Meta Webhook verification succeeded! Echoing challenge back.');
        return res.status(200).send(challenge);
      } else {
        logger.error(`❌ Meta Webhook verification failed. Token mismatch. Expected: "${localVerifyToken}", Received: "${token}"`);
        throw new ForbiddenError('Webhook verification failed: Token mismatch');
      }
    }

    throw new BadRequestError('Webhook verification failed: Missing required query parameters');
  } catch (error) {
    next(error);
  }
};

// 2. POST /webhook/meta - Event ingestion endpoint called by Meta when ads form is submitted
export const receiveWebhookEvent = async (req, res, next) => {
  try {
    const body = req.body;

    logger.info(`webhookController: Received Meta event callback body: ${JSON.stringify(body)}`);

    // Must verify object matches page
    if (body.object !== 'page') {
      logger.warn(`webhookController: Ignored non-page object type: "${body.object}"`);
      return sendSuccess(res, 'Ignored non-page webhook event object');
    }

    const entries = body.entry;
    if (!Array.isArray(entries)) {
      throw new BadRequestError('Invalid webhook payload: Missing entry array');
    }

    // Store every lead first. Fetching the details can fail (expired token, Meta outage), and Meta does not
    // send a lead again once we have answered 200.
    let stored = 0;
    for (const entry of entries) {
      if (!Array.isArray(entry.changes)) continue;
      for (const change of entry.changes) {
        if (change.field !== 'leadgen') continue;
        const { leadgen_id: leadgenId, form_id: formId, page_id: pageId } = change.value || {};
        if (!leadgenId) {
          logger.warn('webhookController: change field matches "leadgen" but leadgen_id is missing.');
          continue;
        }
        await saveLeadEvent({ leadgenId, formId, pageId: pageId || entry.id });
        stored++;
      }
    }

    sendSuccess(res, 'Meta webhook event received', { stored });
    processLeadInbox(); // after the answer, so a slow Graph API never makes Meta wait
  } catch (error) {
    // Not stored: answer with an error so that Meta sends it again.
    logger.error(`webhookController: Meta webhook not stored: ${error.message}`);
    return sendError(res, 'Webhook event could not be stored', null, error.statusCode || 500);
  }
};

/**
 * POST /webhook/website — capture leads from a website, landing page or any portal form.
 * Auth: header `x-api-key` (or ?key=) must equal WEBSITE_WEBHOOK_KEY.
 * Body: { name, phone, email?, city? (or location), age?, gender?, service? (or treatment), disease?,
 *         preferredDate?, source?, campaign?, message?, ...anything else → customFields }
 */
export const receiveWebsiteLead = async (req, res, next) => {
  try {
    const expected = process.env.WEBSITE_WEBHOOK_KEY;
    const key = req.headers['x-api-key'] || req.query.key;
    if (!expected || key !== expected) throw new ForbiddenError('Invalid or missing API key');

    const {
      name, phone, email, city, location, age, gender, service, treatment, disease, preferredDate,
      source, campaign, message, ...rest
    } = req.body || {};
    const cleanPhone = normalisePhone(phone);
    if (!isPlausiblePhone(cleanPhone)) throw new BadRequestError('A valid phone number is required');

    const existing = await Lead.findOne({ phone: cleanPhone });
    if (existing) {
      // Double click or a script repeating one number: count it once per 10 minutes.
      const recent = new Date(Date.now() - 10 * 60 * 1000);
      const justCame = existing.createdAt > recent
        || await Activity.exists({ lead: existing._id, type: 'enquiry', createdAt: { $gte: recent } });
      if (justCame) return sendSuccess(res, 'Enquiry recorded', { leadId: existing._id, duplicate: true });
      existing.enquiryCount = (existing.enquiryCount || 1) + 1;
      await existing.save();
      await logActivity({ lead: existing, type: 'enquiry', message: `Repeat enquiry via ${String(source || 'Website').slice(0, 60)}${message ? `: ${String(message).slice(0, 2000)}` : ''}` });
      return sendSuccess(res, 'Enquiry recorded', { leadId: existing._id, duplicate: true });
    }

    const customFields = {};
    for (const [k, v] of Object.entries(rest).slice(0, 20)) {
      if (k === HONEYPOT_FIELD || !/^[\w \-?]{1,60}$/.test(k)) continue; // odd names cannot be stored
      if (v !== null && v !== undefined && typeof v !== 'object') customFields[k] = String(v).slice(0, 1000);
    }
    if (message) customFields.message = String(message).slice(0, 2000);
    const chosenService = String(service || treatment || '').slice(0, 120);
    const ageNum = parseInt(age, 10);
    // A date without a time ("2026-12-20") is read as 11:00 local time instead of midnight UTC (5:30 am IST).
    const prefRaw = String(preferredDate || '').trim();
    const appointmentDate = prefRaw && !Number.isNaN(new Date(prefRaw).getTime())
      ? (/^\d{4}-\d{2}-\d{2}$/.test(prefRaw) ? new Date(`${prefRaw}T11:00:00`) : new Date(prefRaw))
      : null;

    const lead = new Lead({
      name: String(name || 'Website Visitor').slice(0, 200),
      phone: cleanPhone,
      email: String(email || '').slice(0, 200),
      city: String(city || location || '').slice(0, 120),
      source: String(source || 'Website').slice(0, 60),
      campaignName: String(campaign || '').slice(0, 200),
      age: Number.isFinite(ageNum) && ageNum > 0 && ageNum <= 120 ? ageNum : null,
      gender: gender ? String(gender).slice(0, 20) : '',
      service: chosenService,
      diseaseCategory: categoryForService(chosenService),
      diseaseName: disease ? String(disease).slice(0, 120) : '',
      appointmentType: 'Free Consultation',
      appointmentAt: appointmentDate,
      customFields,
      history: [{ status: 'New', changedBy: 'System (Website)', comment: 'Lead captured from website form' }],
    });
    await applyAutoAssign(lead);
    await lead.save();
    await logActivity({ lead, type: 'lead_created', message: `Lead captured from ${lead.source}` });
    return sendSuccess(res, 'Lead captured', { leadId: lead._id }, 201);
  } catch (error) {
    next(error);
  }
};
