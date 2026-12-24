import logger from '../config/logger.js';
import Lead from '../models/Lead.js';
import Activity from '../models/Activity.js';
import MetaLeadEvent from '../models/MetaLeadEvent.js';
import metaService from './metaService.js';
import { applyAutoAssign } from './assignmentService.js';
import { logActivity } from './activityService.js';

const MINUTE = 60 * 1000;
const RETRY_MINUTES = [1, 5, 15, 60]; // then every 6 hours
const LATER_MINUTES = 6 * 60;
const GIVE_UP_AFTER = 30 * 24 * 60 * MINUTE;
const LEASE = 5 * MINUTE; // a lead being processed when the server stops is picked up again after this

/** Stores one notification. Safe to call again for the same lead. Throws if it could not be stored. */
export const saveLeadEvent = async ({ leadgenId, pageId, formId }) => {
  try {
    await MetaLeadEvent.updateOne(
      { _id: String(leadgenId) },
      { $setOnInsert: { pageId: String(pageId || ''), formId: String(formId || ''), status: 'pending', attempts: 0, nextAttemptAt: new Date(), receivedAt: new Date() } },
      { upsert: true }
    );
  } catch (err) {
    if (err.code !== 11000) throw err; // 11000: another request stored the same lead at the same moment
  }
};

/** Fetches one lead from Meta and saves it (or logs a repeat enquiry). Safe to run twice for one lead. */
export const importMetaLead = async (leadgenId) => {
  if (await Lead.findOne({ metaLeadgenId: leadgenId })) {
    logger.info(`metaLeadInbox: lead ${leadgenId} is already in the CRM`);
    return;
  }

  const raw = await metaService.fetchLeadData(leadgenId);
  const data = metaService.transformLeadData(raw);

  // Repeat enquiry from a known phone number: log it on the existing lead instead of duplicating.
  const samePhone = data.phone !== '0000000000' && await Lead.findOne({ phone: data.phone });
  if (samePhone) {
    if (await Activity.exists({ lead: samePhone._id, type: 'enquiry', 'meta.leadgenId': leadgenId })) return;
    samePhone.enquiryCount = (samePhone.enquiryCount || 1) + 1;
    await samePhone.save();
    await logActivity({ lead: samePhone, type: 'enquiry', message: `Repeat enquiry via Meta (${data.campaignName})`, meta: { leadgenId } });
    logger.info(`metaLeadInbox: repeat enquiry for existing lead ${samePhone._id}`);
    return;
  }

  const lead = new Lead(data);
  lead.history.push({ status: 'New', changedBy: 'System (Meta Webhook)', comment: 'Lead received from Meta Lead Ads' });
  await applyAutoAssign(lead);
  await lead.save();
  await logActivity({ lead, type: 'lead_created', message: `Lead received from Meta (${lead.campaignName})` });
  logger.info(`metaLeadInbox: saved Meta lead ${leadgenId} as ${lead._id}`);
};

/** Takes the next due event. The lease stops two servers, or two runs, from taking the same one. */
const claimNext = () => MetaLeadEvent.findOneAndUpdate(
  { status: 'pending', nextAttemptAt: { $lte: new Date() } },
  { $inc: { attempts: 1 }, $set: { nextAttemptAt: new Date(Date.now() + LEASE) } },
  { sort: { nextAttemptAt: 1 }, returnDocument: 'after' }
);

let running = false;

/** Processes every due lead, one by one. A failing lead is rescheduled and never stops the others. */
export const processLeadInbox = async () => {
  if (running) return;
  running = true;
  try {
    for (let event = await claimNext(); event; event = await claimNext()) {
      try {
        await importMetaLead(event._id);
        await MetaLeadEvent.updateOne({ _id: event._id }, { $set: { status: 'done', doneAt: new Date(), lastError: '' } });
      } catch (err) {
        const giveUp = Date.now() - new Date(event.receivedAt).getTime() > GIVE_UP_AFTER;
        const wait = RETRY_MINUTES[event.attempts - 1] ?? LATER_MINUTES;
        logger.error(`metaLeadInbox: lead ${event._id} not saved (attempt ${event.attempts}): ${err.message}. ${giveUp ? 'Giving up.' : `Next try in ${wait} min.`}`);
        await MetaLeadEvent.updateOne({ _id: event._id }, {
          $set: { status: giveUp ? 'failed' : 'pending', nextAttemptAt: new Date(Date.now() + wait * MINUTE), lastError: String(err.message).slice(0, 500) },
        });
      }
    }
  } catch (err) {
    logger.error(`metaLeadInbox: ${err.message}`); // database unavailable: the next run tries again
  } finally {
    running = false;
  }
};

/** Checks for due retries every 30 seconds. */
export const startLeadInbox = () => {
  processLeadInbox();
  setInterval(processLeadInbox, 30 * 1000).unref();
};
