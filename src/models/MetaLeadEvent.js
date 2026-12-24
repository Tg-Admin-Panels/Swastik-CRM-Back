import mongoose from 'mongoose';

/**
 * Inbox of Meta lead notifications. Every notification is stored here before we answer Meta, so a lead
 * whose details cannot be fetched or saved is retried instead of lost (see services/metaLeadInbox.js).
 * _id is Meta's leadgen_id, so one lead can never be queued twice.
 */
const MetaLeadEventSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  pageId: { type: String, default: '' },
  formId: { type: String, default: '' },
  status: { type: String, enum: ['pending', 'done', 'failed'], default: 'pending' },
  attempts: { type: Number, default: 0 },
  nextAttemptAt: { type: Date, default: Date.now },
  lastError: { type: String, default: '' },
  receivedAt: { type: Date, default: Date.now },
  doneAt: { type: Date, default: null },
});

MetaLeadEventSchema.index({ status: 1, nextAttemptAt: 1 });

export default mongoose.model('MetaLeadEvent', MetaLeadEventSchema);
