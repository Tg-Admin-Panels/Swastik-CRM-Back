import dotenv from 'dotenv';
dotenv.config();

import mongoose from 'mongoose';
import Lead from '../src/models/Lead.js';
import { safeFields } from '../src/utils/fieldKey.js';

const GRAPH_VERSION = 'v23.0';
const PAGE_LIMIT = 100;

const log = {
  info:    (msg) => console.log(`\x1b[36m[INFO]\x1b[0m   ${msg}`),
  success: (msg) => console.log(`\x1b[32m[OK]\x1b[0m     ${msg}`),
  skip:    (msg) => console.log(`\x1b[33m[SKIP]\x1b[0m   ${msg}`),
  error:   (msg) => console.log(`\x1b[31m[ERROR]\x1b[0m  ${msg}`),
  divider: ()    => console.log('\x1b[90m' + '─'.repeat(58) + '\x1b[0m'),
};

// Holds the active token — starts as user token, upgraded to page token before fetching leads
let activeToken = '';

/**
 * Calls Meta Graph API and returns parsed JSON. Throws on API error.
 */
async function graphGet(path, params = {}) {
  const qs = new URLSearchParams({ access_token: activeToken, ...params });
  const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${path}?${qs}`);
  const data = await res.json();
  if (data.error) throw new Error(`[${data.error.code}] ${data.error.message}`);
  return data;
}

/**
 * Paginates through a Graph API edge and returns all results.
 */
async function fetchAllPages(path, params = {}) {
  const results = [];
  let data = await graphGet(path, { ...params, limit: PAGE_LIMIT });
  results.push(...(data.data || []));

  while (data.paging?.next) {
    const after = new URL(data.paging.next).searchParams.get('after');
    data = await graphGet(path, { ...params, limit: PAGE_LIMIT, after });
    results.push(...(data.data || []));
  }
  return results;
}

/**
 * Exchanges the user/system token for a Page Access Token.
 * Calls GET /me/accounts which returns a page token for every page the token has access to.
 */
async function resolvePageAccessToken(pageId) {
  log.info('Resolving Page Access Token from user token via /me/accounts...');

  const data = await graphGet('me/accounts', { fields: 'id,name,access_token' });
  const pages = data.data || [];

  if (!pages.length) {
    throw new Error(
      'No pages found for this token. Make sure the token has pages_show_list or pages_manage_ads permission.'
    );
  }

  const match = pages.find((p) => p.id === pageId);

  if (!match) {
    const ids = pages.map((p) => `${p.name} (${p.id})`).join(', ');
    throw new Error(
      `Page ID ${pageId} not found in accessible pages. Found: ${ids}\nCheck META_PAGE_ID in .env.`
    );
  }

  log.success(`Page Access Token resolved for page: "${match.name}" (${match.id})`);
  return match.access_token;
}

/**
 * Transforms a raw Meta lead into a document matching the Lead schema.
 */
function transformLead(raw, formName) {
  const fields = {};
  (raw.field_data || []).forEach((f) => {
    if (f.name && f.values?.[0] !== undefined) fields[f.name] = f.values[0];
  });

  const name =
    fields.full_name ||
    fields.name ||
    (fields.first_name ? `${fields.first_name} ${fields.last_name || ''}`.trim() : null) ||
    'Anonymous User';

  const phone =
    fields.phone_number || fields.phone || fields.mobile || fields.contact_number || '0000000000';

  const leadDate = raw.created_time ? new Date(raw.created_time) : new Date();

  return {
    name,
    phone,
    email:         fields.email || fields.email_address || '',
    city:          fields.city  || fields.location || fields.state || '',
    source:        'Meta',
    campaignName:  raw.campaign_name || '',
    adName:        raw.ad_name || '',
    formName:      formName || (raw.form_id ? `Form-${raw.form_id}` : 'Meta Form'),
    metaLeadgenId: raw.id,
    customFields:  safeFields(fields),
    leadStatus:    'New',
    assignedTo:    null,
    createdAt:     leadDate,
    updatedAt:     leadDate,
    notes:         [],
    history: [{
      status:    'New',
      changedBy: 'System (Meta Historical Sync)',
      changedAt: leadDate,
      comment:   'Lead imported via syncMetaLeads script',
    }],
  };
}

async function syncMetaLeads() {
  log.divider();
  log.info('Meta → MongoDB Historical Lead Sync');
  log.divider();

  // ── Validate required env vars ─────────────────────────────────────────
  const { META_ACCESS_TOKEN, META_PAGE_ID, MONGODB_URI } = process.env;

  if (!META_ACCESS_TOKEN || META_ACCESS_TOKEN.startsWith('your_')) {
    log.error('META_ACCESS_TOKEN is missing or placeholder in .env'); process.exit(1);
  }
  if (!META_PAGE_ID) {
    log.error('META_PAGE_ID is missing in .env'); process.exit(1);
  }
  if (!MONGODB_URI) {
    log.error('MONGODB_URI is missing in .env'); process.exit(1);
  }

  // ── Set user token and exchange for page token ─────────────────────────
  activeToken = META_ACCESS_TOKEN;
  activeToken = await resolvePageAccessToken(META_PAGE_ID);
  log.divider();

  // ── Connect to MongoDB ─────────────────────────────────────────────────
  log.info('Connecting to MongoDB...');
  await mongoose.connect(MONGODB_URI);
  log.success('MongoDB connected');
  log.divider();

  let totalInserted = 0;
  let totalSkipped  = 0;
  let totalErrors   = 0;

  try {
    // ── Fetch all lead gen forms on the page ───────────────────────────
    log.info(`Fetching lead gen forms for Page ID: ${META_PAGE_ID}`);
    const forms = await fetchAllPages(`${META_PAGE_ID}/leadgen_forms`, {
      fields: 'id,name,status',
    });
    log.success(`Found ${forms.length} form(s)`);
    log.divider();

    // ── Process each form ──────────────────────────────────────────────
    for (const form of forms) {
      log.info(`Form: "${form.name}"  (${form.id})  [${form.status}]`);

      let rawLeads;
      try {
        rawLeads = await fetchAllPages(`${form.id}/leads`, {
          fields: 'id,created_time,field_data,ad_id,ad_name,campaign_id,campaign_name,form_id',
        });
      } catch (err) {
        log.error(`  Cannot fetch leads: ${err.message}`);
        totalErrors++;
        continue;
      }

      log.info(`  ${rawLeads.length} lead(s) found`);

      for (const raw of rawLeads) {
        try {
          const doc = transformLead(raw, form.name);

          const result = await Lead.updateOne(
            { metaLeadgenId: doc.metaLeadgenId },
            { $setOnInsert: doc },
            { upsert: true }
          );

          if (result.upsertedCount === 1) {
            totalInserted++;
            log.success(`  [NEW]  ${raw.id}  —  ${doc.name}`);
          } else {
            totalSkipped++;
            log.skip(`  [DUP]  ${raw.id}  (already in DB)`);
          }
        } catch (err) {
          totalErrors++;
          log.error(`  [FAIL] ${raw.id}: ${err.message}`);
        }
      }

      log.divider();
    }

    // ── Summary ────────────────────────────────────────────────────────
    log.success('Sync complete');
    log.success(`  Inserted : ${totalInserted} new lead(s)`);
    log.skip(`  Skipped  : ${totalSkipped} duplicate(s)`);
    if (totalErrors > 0) log.error(`  Errors   : ${totalErrors}`);

  } finally {
    await mongoose.disconnect();
    log.info('MongoDB disconnected');
    log.divider();
  }
}

syncMetaLeads().catch((err) => {
  console.error('\x1b[31m[FATAL]\x1b[0m', err.message);
  process.exit(1);
});
