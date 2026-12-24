/**
 * Won leads closed from the call log used to have no win date, so reports left them out.
 * Sets the date from the lead's own history.
 *   npm run fix:won-dates              shows what would change
 *   npm run fix:won-dates -- --apply   saves it
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import Lead from '../src/models/Lead.js';
import Settings from '../src/models/Settings.js';

const apply = process.argv.includes('--apply');

await mongoose.connect(process.env.MONGODB_URI);
try {
  const settings = await Settings.findOne({ singleton: 'global' });
  const won = (settings?.stages || []).filter((s) => s.category === 'won').map((s) => s.name);
  const leads = await Lead.find({ leadStatus: { $in: won }, wonAt: null }).select('leadCode leadStatus history').lean();
  let ready = 0;
  for (const lead of leads) {
    // First entry of the last unbroken run in this stage: later edits repeat the stage name in the history.
    let wonAt = null;
    for (const h of [...(lead.history || [])].reverse()) {
      if (h.status !== lead.leadStatus) break;
      wonAt = h.changedAt;
    }
    console.log(`${lead.leadCode || lead._id}: ${wonAt ? new Date(wonAt).toISOString() : 'no date in history, left as it is'}`);
    if (!wonAt) continue;
    ready++;
    if (apply) await Lead.updateOne({ _id: lead._id, wonAt: null }, { $set: { wonAt } });
  }
  console.log(`${leads.length} won lead(s) without a date, ${ready} ${apply ? 'updated' : 'can be fixed. Run again with --apply to save.'}`);
} finally {
  await mongoose.disconnect();
}
