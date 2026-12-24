// Runs without a database: the models' database calls are replaced by small in-memory versions.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'production';
process.env.META_ACCESS_TOKEN = 'EAAtest';
process.env.META_PIXEL_ID = '1';

const Lead = (await import('../src/models/Lead.js')).default;
const Activity = (await import('../src/models/Activity.js')).default;
const Settings = (await import('../src/models/Settings.js')).default;
const Task = (await import('../src/models/Task.js')).default;
const Event = (await import('../src/models/MetaLeadEvent.js')).default;
const { receiveWebhookEvent } = await import('../src/controllers/webhookController.js');
const { logCall } = await import('../src/controllers/activityController.js');
const { updateLeadStatus } = await import('../src/controllers/leadController.js');
const { processLeadInbox } = await import('../src/services/metaLeadInbox.js');

let events, leads, activities, broken, question, conversions, eventStoreDown;

beforeEach(() => {
  events = new Map(); leads = []; activities = []; broken = new Set(); question = 'city'; conversions = 0; eventStoreDown = false;
});

Event.updateOne = async ({ _id }, u, opt) => {
  if (eventStoreDown) throw new Error('database down');
  if (opt?.upsert) { if (!events.has(_id)) events.set(_id, { _id, ...u.$setOnInsert }); return; }
  Object.assign(events.get(_id), u.$set);
};
Event.findOneAndUpdate = async (f, u) => {
  const e = [...events.values()].find((x) => x.status === 'pending' && x.nextAttemptAt <= f.nextAttemptAt.$lte);
  if (!e) return null;
  e.attempts += u.$inc.attempts;
  Object.assign(e, u.$set);
  return { ...e };
};
Lead.findOne = async (q) => leads.find((l) => Object.entries(q).every(([k, v]) => String(l[k]) === String(v))) || null;
Lead.findById = async (id) => leads.find((l) => String(l._id) === String(id));
Lead.updateOne = async () => ({});
Lead.prototype.save = async function () { await this.validate(); if (!leads.includes(this)) leads.push(this); return this; };
Activity.create = async (a) => { activities.push(a); return a; };
Activity.exists = async (q) => activities.some((a) => a.type === q.type && a.meta?.leadgenId === q['meta.leadgenId']);
Task.findOneAndUpdate = async () => null;
const settings = new Settings({});
Settings.get = async () => settings;

globalThis.fetch = async (url) => {
  if (url.includes('/events')) { conversions++; return { ok: true, json: async () => ({}) }; }
  const id = new URL(url).pathname.split('/').pop();
  if (broken.has(id)) return { ok: false, json: async () => ({ error: { message: 'token expired' } }) };
  return {
    ok: true,
    json: async () => ({
      id, created_time: '2026-12-20T10:00:00+0000',
      field_data: [{ name: 'full_name', values: ['Test'] }, { name: 'phone_number', values: [`+9198123456${id.padStart(2, '0')}`] }, { name: question, values: ['answer'] }],
    }),
  };
};

const response = () => ({ status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });
const settle = () => new Promise((r) => { setTimeout(r, 30); });
const deliver = async (...ids) => {
  const res = response();
  await receiveWebhookEvent({ body: { object: 'page', entry: [{ id: 'P', changes: ids.map((i) => ({ field: 'leadgen', value: { leadgen_id: i } })) }] } }, res, () => {});
  await settle();
  return res.code;
};
const makeDue = () => events.forEach((e) => { if (e.status === 'pending') e.nextAttemptAt = new Date(0); });

test('one lead that fails does not stop the others, and is saved on a later try', async () => {
  broken.add('1');
  assert.equal(await deliver('1', '2', '3'), 200);
  assert.deepEqual(leads.map((l) => l.metaLeadgenId), ['2', '3']);
  assert.equal(events.get('1').status, 'pending');
  assert.equal(events.get('1').lastError, 'token expired');
  await processLeadInbox();
  assert.equal(events.get('1').attempts, 1, 'waits before trying again');

  broken.clear();
  makeDue();
  await processLeadInbox();
  assert.equal(leads.length, 3);
  assert.equal(events.get('1').status, 'done');
  assert.equal(leads[2].createdAt.toISOString(), '2026-12-20T10:00:00.000Z', 'keeps the time the form was sent');
});

test('Meta gets an error when the lead cannot be stored, so it sends it again', async () => {
  eventStoreDown = true;
  assert.equal(await deliver('4'), 500);
});

test('a question with a full stop or a leading $ is saved', async () => {
  question = '$budget_(approx._rs)';
  await deliver('5');
  assert.equal(leads[0].customFields.get('budget_(approx__rs)'), 'answer');
});

test('the same lead delivered twice is saved once', async () => {
  await deliver('6');
  await deliver('6');
  assert.equal(leads.length, 1);
  assert.equal(leads[0].enquiryCount, 1);
});

test('a repeat enquiry processed twice is counted once', async () => {
  await deliver('7');
  leads[0].metaLeadgenId = 'older';
  events.clear();
  await deliver('7');
  events.clear();
  await deliver('7');
  assert.equal(leads.length, 1);
  assert.equal(leads[0].enquiryCount, 2);
});

const admin = { _id: 'a'.repeat(24), role: 'admin', name: 'Admin' };
const openLead = () => {
  const lead = new Lead({ name: 'T', phone: '9812345670', leadStatus: 'IPD Done', paymentMode: 'Cash', surgeryCost: 1, nextFollowUpAt: new Date('2027-01-01') });
  leads.push(lead);
  Lead.findOne = async (q) => leads.find((l) => String(l._id) === String(q._id) || (q.metaLeadgenId && l.metaLeadgenId === q.metaLeadgenId)) || null;
  return lead;
};

for (const [name, run] of [
  ['call log', (lead, res, next) => logCall({ params: { id: lead._id }, user: admin, body: { outcome: 'Connected', newStatus: 'Closed Won' } }, res, next)],
  ['lead page', (lead, res, next) => updateLeadStatus({ params: { id: lead._id }, user: admin, body: { status: 'Closed Won' } }, res, next)],
]) {
  test(`Closed Won from the ${name} records the win date and tells Meta once`, async () => {
    const lead = openLead();
    await run(lead, response(), (e) => { throw e; });
    await settle();
    assert.equal(lead.leadStatus, 'Closed Won');
    assert.ok(lead.wonAt instanceof Date);
    assert.equal(lead.nextFollowUpAt, null);
    assert.equal(conversions, 1);
  });
}
