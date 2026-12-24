import mongoose from 'mongoose';
import Activity from '../models/Activity.js';
import Lead from '../models/Lead.js';
import Task from '../models/Task.js';
import Template from '../models/Template.js';
import logger from '../config/logger.js';
import asyncHandler from '../utils/asyncHandler.js';
import { sendSuccess } from '../utils/responseFormatter.js';
import { BadRequestError, ForbiddenError } from '../utils/errorHandler.js';
import { findAccessibleLead, leadScope, actorName, assertCanChangeStage, wonStageNames, applyStageSideEffects, applyPaymentMode, applySurgeryDate, applySurgeryCost } from '../services/leadAccess.js';
import { logActivity, renderTemplate } from '../services/activityService.js';
import { clickToCall, getTelephonyStatus } from '../services/telephonyService.js';
import { sendEmail, emailEnabled, sendWhatsAppText, whatsappApiEnabled, waLink } from '../services/messagingService.js';
import { isManagerOrAdmin } from '../middlewares/auth.js';
import { filesForActivity } from '../services/fileStore.js';
import metaService from '../services/metaService.js';

/** Optionally schedules the next follow-up from a call/message log. */
const scheduleFollowUp = async (lead, user, nextFollowUpAt, note) => {
  if (!nextFollowUpAt) return null;
  const due = new Date(nextFollowUpAt);
  if (Number.isNaN(due.getTime())) return null;
  lead.nextFollowUpAt = due;
  await lead.save();
  return Task.create({
    title: `Follow up with ${lead.name}`,
    type: 'Call',
    description: note || '',
    dueAt: due,
    lead: lead._id,
    assignedUser: lead.assignedUser || user._id,
    createdBy: user._id,
  });
};

const resolveMessage = async ({ templateId, message }, lead, user) => {
  if (templateId) {
    const t = await Template.findById(templateId);
    if (!t) throw new BadRequestError('Template not found');
    return { subject: renderTemplate(t.subject, lead, user), body: renderTemplate(t.body, lead, user) };
  }
  return { subject: '', body: renderTemplate(message, lead, user) };
};

// POST /api/leads/:id/call  — start a call (cloud telephony, or tells the client to use the dialer)
export const initiateCall = asyncHandler(async (req, res) => {
  const lead = await findAccessibleLead(req.user, req.params.id);
  const phone = req.body.phone || lead.phone;
  const status = getTelephonyStatus();

  if (!status.enabled) {
    return sendSuccess(res, 'Use phone dialer', { provider: 'dialer', telLink: `tel:${phone}` });
  }
  if (!req.user.phone) throw new BadRequestError('Add your phone number in your profile to use click-to-call');

  const activity = await logActivity({
    lead, user: req.user, type: 'call', direction: 'outbound', outcome: 'Initiated', provider: status.provider, phone,
  });
  try {
    const result = await clickToCall({ agentPhone: req.user.phone, customerPhone: phone, activityId: activity._id });
    activity.providerId = result.callSid || '';
    await activity.save();
    return sendSuccess(res, 'Call initiated — your phone will ring first', { provider: status.provider, activityId: activity._id });
  } catch (err) {
    activity.outcome = 'Failed';
    activity.message = err.message;
    await activity.save();
    throw new BadRequestError(err.message);
  }
});

// POST /api/leads/:id/calls — log a call outcome (manual dialer or after a cloud call)
export const logCall = asyncHandler(async (req, res) => {
  const lead = await findAccessibleLead(req.user, req.params.id);
  const { outcome, duration, direction, notes, nextFollowUpAt, newStatus, activityId, fileIds } = req.body;
  const files = await filesForActivity(lead._id, fileIds);
  const moving = newStatus && newStatus !== lead.leadStatus;
  if (moving) await assertCanChangeStage(req.user, lead.leadStatus, newStatus);
  const stage = moving ? await applyStageSideEffects(lead, newStatus) : null;
  // Checked before the call is logged, so a missing payment mode saves nothing
  const paymentNote = moving
    ? await applyPaymentMode(lead, lead.leadStatus, newStatus, req.body.paymentMode) + applySurgeryDate(lead, lead.leadStatus, newStatus, req.body.surgeryAt)
      + applySurgeryCost(lead, lead.leadStatus, newStatus, req.body.surgeryCost)
    : '';

  let activity;
  if (activityId) {
    activity = await Activity.findOne({ _id: activityId, lead: lead._id });
    if (activity) {
      activity.outcome = outcome || activity.outcome;
      if (duration !== undefined) activity.duration = duration;
      if (notes) activity.message = notes;
      if (files.length) activity.files.push(...files);
      await activity.save();
    }
  }
  if (!activity) {
    activity = await logActivity({
      lead, user: req.user, type: 'call', direction: direction || 'outbound', outcome: outcome || 'Connected',
      duration: Number(duration) || 0, message: notes || '', phone: lead.phone, files,
    });
  }

  if (newStatus && newStatus !== lead.leadStatus) {
    lead.history.push({ status: newStatus, changedBy: actorName(req.user), comment: `After call: ${outcome}${paymentNote}` });
    lead.leadStatus = newStatus;
    await lead.save();
    if (stage?.category === 'won') metaService.notifyMetaConversion(lead).catch(() => {});
  }
  if (outcome === 'Wrong Number' && !newStatus && !(await wonStageNames()).includes(lead.leadStatus)) { // won leads stay won
    lead.leadStatus = 'Invalid Number';
    await lead.save();
  }

  // Close the earliest pending call/follow-up task for this lead, since the call happened.
  // With a new follow-up date the call replaces the next pending task whatever its date.
  if (req.body.completeTask !== false) {
    const dueFilter = nextFollowUpAt ? {} : { dueAt: { $lte: new Date(Date.now() + 86400000) } };
    await Task.findOneAndUpdate(
      { lead: lead._id, status: 'Pending', ...dueFilter },
      { status: 'Completed', completedAt: new Date(), outcome: `Call: ${outcome}` },
      { sort: { dueAt: 1 } }
    );
  }
  const task = await scheduleFollowUp(lead, req.user, nextFollowUpAt, notes);
  if (!nextFollowUpAt && lead.nextFollowUpAt && lead.nextFollowUpAt < new Date()) {
    lead.nextFollowUpAt = null;
    await lead.save();
  }

  const fresh = await Lead.findById(lead._id);
  return sendSuccess(res, 'Call logged', { activity, task, lead: fresh }, 201);
});

// POST /api/leads/:id/whatsapp
export const sendWhatsApp = asyncHandler(async (req, res) => {
  const lead = await findAccessibleLead(req.user, req.params.id);
  const { body } = await resolveMessage(req.body, lead, req.user);
  if (!body.trim()) throw new BadRequestError('Message is empty');

  let sent = false;
  let providerId = '';
  if (whatsappApiEnabled() && req.body.viaApi !== false) {
    const r = await sendWhatsAppText({ to: lead.phone, text: body });
    sent = r.sent;
    providerId = r.id;
  }
  const activity = await logActivity({
    lead, user: req.user, type: 'whatsapp', direction: 'outbound', message: body,
    provider: sent ? 'whatsapp_api' : 'manual', providerId, outcome: sent ? 'Sent' : 'Opened in WhatsApp', phone: lead.phone,
  });
  await scheduleFollowUp(lead, req.user, req.body.nextFollowUpAt);
  return sendSuccess(res, sent ? 'WhatsApp message sent' : 'Opening WhatsApp', { sent, link: sent ? null : waLink(lead.phone, body), activity });
});

// POST /api/leads/:id/email
export const sendLeadEmail = asyncHandler(async (req, res) => {
  const lead = await findAccessibleLead(req.user, req.params.id);
  if (!lead.email) throw new BadRequestError('This lead has no email address');
  const resolved = await resolveMessage(req.body, lead, req.user);
  const subject = req.body.subject ? renderTemplate(req.body.subject, lead, req.user) : resolved.subject;
  const body = resolved.body;
  if (!subject || !body) throw new BadRequestError('Subject and message are required');

  let sent = false;
  if (emailEnabled()) {
    const r = await sendEmail({ to: lead.email, subject, text: body, replyTo: req.user.email });
    sent = r.sent;
  }
  const activity = await logActivity({
    lead, user: req.user, type: 'email', direction: 'outbound', subject, message: body,
    provider: sent ? 'smtp' : 'manual', outcome: sent ? 'Sent' : 'Opened in mail app',
  });
  const mailto = `mailto:${lead.email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  return sendSuccess(res, sent ? 'Email sent' : 'Opening mail app', { sent, link: sent ? null : mailto, activity });
});

// POST /api/leads/:id/activities — log a meeting / site visit / sms / other touchpoint
export const logGenericActivity = asyncHandler(async (req, res) => {
  const lead = await findAccessibleLead(req.user, req.params.id);
  const { type, message, subject, outcome, occurredAt, nextFollowUpAt } = req.body;
  const activity = await logActivity({
    lead, user: req.user, type, message, subject, outcome,
    occurredAt: occurredAt ? new Date(occurredAt) : new Date(), direction: 'outbound',
  });
  await scheduleFollowUp(lead, req.user, nextFollowUpAt, message);
  return sendSuccess(res, 'Activity logged', activity, 201);
});

// GET /api/activities/calls — call log across leads
export const listCalls = asyncHandler(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(200, parseInt(req.query.limit, 10) || 30);
  const filter = { type: req.query.type ? { $in: String(req.query.type).split(',') } : 'call' };

  if (!isManagerOrAdmin(req.user)) filter.user = req.user._id;
  else if (req.query.user && mongoose.isValidObjectId(req.query.user)) filter.user = new mongoose.Types.ObjectId(req.query.user);
  if (req.query.outcome) filter.outcome = { $in: String(req.query.outcome).split(',') };
  else if (req.query.excludeInitiated === 'true') filter.outcome = { $ne: 'Initiated' };
  if (req.query.direction) filter.direction = req.query.direction;
  if (req.query.lead && mongoose.isValidObjectId(req.query.lead)) filter.lead = new mongoose.Types.ObjectId(req.query.lead);
  if (req.query.dateFrom || req.query.dateTo) {
    filter.occurredAt = {};
    if (req.query.dateFrom) { const d = new Date(req.query.dateFrom); d.setHours(0, 0, 0, 0); filter.occurredAt.$gte = d; }
    if (req.query.dateTo) { const d = new Date(req.query.dateTo); d.setHours(23, 59, 59, 999); filter.occurredAt.$lte = d; }
  }

  const [total, items, stats] = await Promise.all([
    Activity.countDocuments(filter),
    Activity.find(filter).sort({ occurredAt: -1 }).skip((page - 1) * limit).limit(limit)
      // Lead details let the "Calls done" view show each patient's next follow-up under the call
      .populate('lead', 'name phone alternatePhone leadStatus leadCode city nextFollowUpAt diseaseName diseaseCategory assignedTo').lean(),
    Activity.aggregate([
      { $match: filter },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          connected: { $sum: { $cond: [{ $or: [{ $eq: ['$outcome', 'Connected'] }, { $gt: ['$duration', 0] }] }, 1, 0] } },
          totalDuration: { $sum: '$duration' },
        },
      },
    ]),
  ]);

  return sendSuccess(res, 'Calls retrieved', {
    items,
    stats: stats[0] || { total: 0, connected: 0, totalDuration: 0 },
    pagination: { total, currentPage: page, totalPages: Math.max(1, Math.ceil(total / limit)), limit },
  });
});

/**
 * POST /api/activities/calls/sync — bulk upload of phone call logs (e.g. from an Android
 * companion app reading the SIM call log). Calls are matched to leads by phone number.
 * Body: { calls: [{ phone, direction, duration, startedAt, outcome, recordingUrl, externalId }] }
 */
export const syncCallLogs = asyncHandler(async (req, res) => {
  const { calls } = req.body;
  let matched = 0, created = 0, duplicates = 0;

  for (const c of calls) {
    const digits = String(c.phone || '').replace(/\D/g, '').slice(-10);
    if (digits.length < 10) continue;
    const lead = await Lead.findOne({ $or: [{ phone: new RegExp(`${digits}$`) }, { alternatePhone: new RegExp(`${digits}$`) }], ...leadScope(req.user) });
    if (!lead) continue;
    matched++;

    const externalId = c.externalId || `${req.user._id}-${digits}-${new Date(c.startedAt).getTime()}`;
    if (await Activity.exists({ providerId: externalId })) { duplicates++; continue; }

    await logActivity({
      lead, user: req.user, type: 'call', direction: c.direction === 'inbound' ? 'inbound' : 'outbound',
      duration: Number(c.duration) || 0,
      outcome: c.outcome || (Number(c.duration) > 0 ? 'Connected' : 'No Answer'),
      recordingUrl: c.recordingUrl || '', provider: 'mobile_sync', providerId: externalId, phone: c.phone,
      occurredAt: c.startedAt ? new Date(c.startedAt) : new Date(),
    });
    created++;
  }
  return sendSuccess(res, 'Call logs synced', { received: calls.length, matched, created, duplicates });
});

// DELETE /api/activities/:activityId (admin/manager)
export const deleteActivity = asyncHandler(async (req, res) => {
  if (!isManagerOrAdmin(req.user)) throw new ForbiddenError('Only managers can delete activities');
  await Activity.deleteOne({ _id: req.params.activityId });
  return sendSuccess(res, 'Activity deleted');
});

/** Exotel status callback (public, protected by TELEPHONY_WEBHOOK_TOKEN). */
export const exotelCallback = async (req, res) => {
  try {
    const expected = process.env.TELEPHONY_WEBHOOK_TOKEN;
    if (!expected || req.query.token !== expected) return res.status(403).json({ success: false });

    const b = req.body || {};
    const callSid = String(b.CallSid || b.CallSID || '');
    const filter = req.query.activity && mongoose.isValidObjectId(req.query.activity)
      ? { _id: req.query.activity } : { providerId: callSid };
    // Without any call ID the filter would match an unrelated call.
    const activity = filter._id || callSid ? await Activity.findOne(filter) : null;
    if (activity) {
      const duration = parseInt(b.ConversationDuration || b.DialCallDuration || b.Duration || '0', 10) || 0;
      const statusMap = { completed: 'Connected', 'no-answer': 'No Answer', busy: 'Busy', failed: 'Failed', canceled: 'No Answer' };
      activity.duration = duration;
      activity.outcome = duration > 0 ? 'Connected' : statusMap[String(b.Status || '').toLowerCase()] || activity.outcome;
      activity.recordingUrl = b.RecordingUrl || activity.recordingUrl;
      activity.providerId = callSid || activity.providerId;
      activity.meta = { ...(activity.meta || {}), exotel: b };
      await activity.save();
      if (duration > 0) await Lead.updateOne({ _id: activity.lead }, { lastContactedAt: new Date() });
    }
    return res.status(200).json({ success: true });
  } catch (err) {
    logger.error(`exotelCallback: ${err.message}`);
    return res.status(200).json({ success: false });
  }
};
