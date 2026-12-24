import crypto from 'crypto';
import logger from '../config/logger.js';
import { categoryForService } from '../config/eyeCare.js';
import { isLocalDev } from '../middlewares/webhookGuard.js';
import { normalisePhone, withCountryCode } from '../utils/phone.js';
import { safeFields } from '../utils/fieldKey.js';

/**
 * Service to interact with the Facebook Graph API to retrieve Lead details.
 */
class MetaService {
  /**
   * Fetches detailed lead information using a leadgen_id.
   * @param {string} leadgenId The Facebook leadgen_id returned by the webhook event.
   * @returns {Promise<object>} Transformed Lead Details
   */
  async fetchLeadData(leadgenId) {
    const accessToken = process.env.META_ACCESS_TOKEN;
    const isDev = isLocalDev();

    logger.info(`metaService: Fetching lead details for leadgen_id: ${leadgenId}`);

    // If simulating in local dev, or if no access token is set, fall back to mock data
    const tokenMissing = !accessToken || accessToken.startsWith('EAAB_dummy') || accessToken.startsWith('your_');

    // Fake lead data is for local testing only. In production a missing token is an error, never a fake lead.
    if (!isDev && tokenMissing) {
      logger.error(`metaService: META_ACCESS_TOKEN is not configured; cannot fetch lead ${leadgenId}`);
      throw new Error('META_ACCESS_TOKEN is not configured');
    }

    if (isDev && (leadgenId === '987654321234567' || tokenMissing)) {
      logger.info('metaService: [MOCK MODE] Returning mocked lead details.');
      
      // Simulate slight network latency
      await new Promise((resolve) => setTimeout(resolve, 300));

      return {
        id: leadgenId,
        created_time: new Date().toISOString(),
        campaign_name: 'Cataract Awareness – Delhi NCR',
        ad_name: 'Free Eye Check-up Ad',
        form_name: 'Free Eye Consultation Form',
        // Same shape as a real Meta lead: the phone comes with +91
        field_data: [
          { name: 'full_name', values: ['Sunita Sharma'] },
          { name: 'phone_number', values: ['+919876543210'] },
          { name: 'city', values: ['Delhi'] },
          { name: 'which_treatment_are_you_looking_for?', values: ['Cataract Treatment'] },
          { name: 'age', values: ['62'] },
        ],
      };
    }

    try {
      const graphUrl = `https://graph.facebook.com/v23.0/${leadgenId}`;
      const params = new URLSearchParams({
        fields: 'created_time,field_data,campaign_name,ad_name,form_id',
        access_token: accessToken,
      });

      const response = await fetch(`${graphUrl}?${params.toString()}`);
      const data = await response.json();

      if (!response.ok) {
        logger.error(`metaService: Graph API responded with error: ${JSON.stringify(data)}`);
        throw new Error(data?.error?.message || 'Graph API request failed');
      }

      logger.info('metaService: Successfully retrieved lead from Graph API.');
      return data;
    } catch (error) {
      logger.error(`metaService: Error calling Meta Graph API: ${error.message}`);
      throw error;
    }
  }

  /**
   * Helper utility to transform standard Meta Graph API field_data into flat key-values
   * @param {object} metaLeadRaw Raw lead object from Graph API
   * @returns {object} Flat key-values
   */
  transformLeadData(metaLeadRaw) {
    const fields = {};

    if (Array.isArray(metaLeadRaw.field_data)) {
      metaLeadRaw.field_data.forEach((field) => {
        if (field.name && Array.isArray(field.values) && field.values.length > 0) {
          fields[field.name] = field.values[0];
        }
      });
    }

    // Detect name from common Meta field name patterns
    const name =
      fields.full_name ||
      fields.name ||
      (fields.first_name
        ? `${fields.first_name}${fields.last_name ? ' ' + fields.last_name : ''}`.trim()
        : null) ||
      'Anonymous User';

    // Detect phone from common patterns
    const phone =
      normalisePhone(fields.phone_number || fields.phone || fields.mobile || fields.contact_number) ||
      '0000000000';

    // Detect email
    const email = fields.email || fields.email_address || '';

    // Detect city/location
    const city = fields.city || fields.location || fields.state || '';

    // Eye-care questions on the lead form (field names depend on how the Meta form was built)
    const findField = (re) => Object.entries(fields).find(([k]) => re.test(k))?.[1] || '';
    const service = findField(/service|treatment|surgery|procedure/i);
    const ageNum = parseInt(findField(/(^|_)age($|_|\?)/i), 10);

    return {
      name,
      phone,
      email,
      city,
      source: 'Meta Ads',
      service,
      diseaseCategory: categoryForService(service),
      age: Number.isFinite(ageNum) && ageNum > 0 && ageNum <= 120 ? ageNum : null,
      campaignName: metaLeadRaw.campaign_name || 'Meta Ads Campaign',
      adName: metaLeadRaw.ad_name || 'Meta Ad Group',
      formName: metaLeadRaw.form_id ? `Form-${metaLeadRaw.form_id}` : 'Meta Form',
      metaLeadgenId: metaLeadRaw.id,
      createdAt: metaLeadRaw.created_time ? new Date(metaLeadRaw.created_time) : new Date(),
      customFields: safeFields(fields),
    };
  }

  async notifyMetaConversion(lead) {
    const pixelId = process.env.META_PIXEL_ID;
    const accessToken = process.env.META_ACCESS_TOKEN;

    if (!pixelId || pixelId === 'your_meta_pixel_id_here') {
      logger.warn('metaService: META_PIXEL_ID not configured — skipping Meta Conversions API call');
      return;
    }

    const hash = (val) => crypto.createHash('sha256').update(val.trim().toLowerCase()).digest('hex');

    const userData = {};
    // Meta matches phones with the country code, digits only (e.g. 919876543210)
    if (lead.phone && lead.phone !== '0000000000') userData.ph = [hash(withCountryCode(lead.phone))];
    if (lead.email) userData.em = [hash(lead.email)];

    const payload = {
      data: [{
        event_name: 'CompleteRegistration',
        event_time: Math.floor(Date.now() / 1000),
        action_source: 'crm',
        user_data: userData,
        custom_data: {
          lead_id: lead.metaLeadgenId,
          currency: 'INR',
          value: 1,
        },
      }],
    };

    try {
      const url = `https://graph.facebook.com/v23.0/${pixelId}/events?access_token=${accessToken}`;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json();

      if (!response.ok) {
        logger.error(`metaService: Conversions API error: ${JSON.stringify(data.error)}`);
      } else {
        logger.info(`metaService: ✅ Conversion event sent to Meta for lead: "${lead.name}"`);
      }
    } catch (err) {
      logger.error(`metaService: Conversions API request failed: ${err.message}`);
    }
  }
}

export default new MetaService();
