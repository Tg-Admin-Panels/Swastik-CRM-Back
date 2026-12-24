/**
 * Finds leads that are at Meta but missing in the CRM, and queues them for the running server to import.
 *   npm run recover:leads                        last 30 days, shows the count per form only
 *   npm run recover:leads -- --days=90           a longer period
 *   npm run recover:leads -- --days=90 --apply   queues them (also requeues leads that had failed)
 * Leads that someone deleted from the CRM on purpose are missing too, so check the counts before --apply.
 * Needs META_ACCESS_TOKEN, META_PAGE_ID and MONGODB_URI.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import Lead from '../src/models/Lead.js';
import Activity from '../src/models/Activity.js';
import MetaLeadEvent from '../src/models/MetaLeadEvent.js';
import { saveLeadEvent } from '../src/services/metaLeadInbox.js';

const { META_ACCESS_TOKEN, META_PAGE_ID, MONGODB_URI } = process.env;
const apply = process.argv.includes('--apply');
const days = Number(process.argv.find((a) => a.startsWith('--days='))?.slice(7) || 30);
if (!META_ACCESS_TOKEN || !META_PAGE_ID || !MONGODB_URI) throw new Error('Set META_ACCESS_TOKEN, META_PAGE_ID and MONGODB_URI');
if (!(days > 0)) throw new Error('--days must be a number above 0');

const graph = async (path, params) => {
  const res = await fetch(`https://graph.facebook.com/v23.0/${path}?${new URLSearchParams(params)}`);
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error?.message || `Meta answered ${res.status}`);
  return data;
};
const all = async (path, params) => {
  const rows = [];
  for (let after; ;) {
    const page = await graph(path, { ...params, limit: 100, ...(after && { after }) });
    rows.push(...(page.data || []));
    after = page.paging?.next && page.paging.cursors?.after;
    if (!after) return rows;
  }
};

const since = Date.now() - days * 86400000;
const { access_token: token } = await graph(META_PAGE_ID, { fields: 'access_token', access_token: META_ACCESS_TOKEN });
const access_token = token || META_ACCESS_TOKEN;

await mongoose.connect(MONGODB_URI);
try {
  let missingTotal = 0;
  let errors = 0;
  for (const form of await all(`${META_PAGE_ID}/leadgen_forms`, { fields: 'id,name', access_token })) {
    try {
      const leads = (await all(`${form.id}/leads`, { fields: 'id,created_time', access_token }))
        .filter((l) => new Date(l.created_time).getTime() >= since);
      const ids = leads.map((l) => l.id);
      const known = new Set([
        ...(await Lead.find({ metaLeadgenId: { $in: ids } }).distinct('metaLeadgenId')),
        ...(await Activity.find({ type: 'enquiry', 'meta.leadgenId': { $in: ids } }).distinct('meta.leadgenId')),
      ]);
      const missing = ids.filter((id) => !known.has(id));
      missingTotal += missing.length;
      console.log(`${form.name}: ${ids.length} at Meta, ${missing.length} missing in the CRM`);
      if (!apply) continue;
      for (const id of missing) {
        await saveLeadEvent({ leadgenId: id, formId: form.id, pageId: META_PAGE_ID });
        await MetaLeadEvent.updateOne({ _id: id, status: 'failed' }, { $set: { status: 'pending', attempts: 0, receivedAt: new Date(), nextAttemptAt: new Date() } });
      }
    } catch (err) {
      errors++;
      console.error(`${form.name}: could not be checked: ${err.message}`);
    }
  }
  console.log(`${missingTotal} lead(s) missing. ${apply ? 'Queued: the running server imports them within a minute.' : 'Nothing changed. Run again with --apply to import them.'}`);
  if (errors) process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
