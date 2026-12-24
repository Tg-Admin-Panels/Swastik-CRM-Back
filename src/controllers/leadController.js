import mongoose from 'mongoose';
import Lead from '../models/Lead.js';
import User from '../models/User.js';
import Activity from '../models/Activity.js';
import Task from '../models/Task.js';
import { removeLeadFiles, filesForActivity } from '../services/fileStore.js';
import Settings from '../models/Settings.js';
import { categoryForService } from '../config/eyeCare.js';
import metaService from '../services/metaService.js';
import { applyAutoAssign } from '../services/assignmentService.js';
import { logActivity } from '../services/activityService.js';
import { leadScope, findAccessibleLead, actorName, assertCanChangeStage, wonStageNames, applyPaymentMode, applySurgeryDate, applySurgeryCost, isGatedClose, stagesBeforeInterested } from '../services/leadAccess.js';
import { dropAgentHidden } from '../middlewares/agentRedact.js';
import { notifyUser, notifyAdmins } from '../services/liveNotify.js';
import { normalisePhone } from '../utils/phone.js';
import { isManagerOrAdmin } from '../middlewares/auth.js';
import { sendSuccess } from '../utils/responseFormatter.js';
import { NotFoundError, BadRequestError, ForbiddenError } from '../utils/errorHandler.js';
import asyncHandler from '../utils/asyncHandler.js';

// ── Helpers ─────────────────────────────────────────────────────────────────

const escapeRegex = (s) => String(s).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');


const startOfDay = (d = new Date()) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const endOfDay = (d = new Date()) => { const x = new Date(d); x.setHours(23, 59, 59, 999); return x; };

/** Builds a Mongo filter from list query params, always restricted to what the user may see. */
export const buildLeadFilter = (query, user) => {
  const filter = { ...leadScope(user) };
  const and = [];

  if (query.status) filter.leadStatus = { $in: String(query.status).split(',') };
  if (query.source) filter.source = { $in: String(query.source).split(',') };
  if (query.priority) filter.priority = { $in: String(query.priority).split(',') };
  if (query.tag) filter.tags = { $in: String(query.tag).split(',') };
  if (query.campaign) filter.campaignName = new RegExp(escapeRegex(query.campaign), 'i');
  if (query.adName) filter.adName = String(query.adName); // exact Meta ad name, from the "Ad" dropdown
  // Eye-care filters (exact match from dropdowns; free text for city / doctor / hospital / referral)
  if (query.diseaseCategory) filter.diseaseCategory = { $in: String(query.diseaseCategory).split(',') };
  if (query.diseaseName) filter.diseaseName = { $in: String(query.diseaseName).split(',') };
  if (query.appointmentType) filter.appointmentType = { $in: String(query.appointmentType).split(',') };
  if (query.paymentMode && isManagerOrAdmin(user)) filter.paymentMode = { $in: String(query.paymentMode).split(',') };
  if (query.lostReason) filter.lostReason = { $in: String(query.lostReason).split(',') };
  if (query.city) filter.city = new RegExp(escapeRegex(query.city.trim()), 'i');
  if (query.hospital) filter.hospitalName = new RegExp(escapeRegex(query.hospital.trim()), 'i');
  if (query.doctor) filter.doctorName = new RegExp(escapeRegex(query.doctor.trim()), 'i');
  if (query.referralAgent) filter.referralAgent = new RegExp(escapeRegex(query.referralAgent.trim()), 'i');
  if (query.ageMin || query.ageMax) {
    filter.age = {};
    if (query.ageMin) filter.age.$gte = Number(query.ageMin);
    if (query.ageMax) filter.age.$lte = Number(query.ageMax);
  }
  const dateRange = (field, from, to) => {
    if (!from && !to) return;
    filter[field] = {};
    if (from) filter[field].$gte = startOfDay(new Date(from));
    if (to) filter[field].$lte = endOfDay(new Date(to));
  };
  dateRange('appointmentAt', query.appointmentFrom, query.appointmentTo);
  dateRange('surgeryAt', query.surgeryFrom, query.surgeryTo);
  dateRange('wonAt', query.wonFrom, query.wonTo);

  if (query.assignee && isManagerOrAdmin(user)) {
    if (query.assignee === 'unassigned') filter.assignedUser = null;
    else if (query.assignee === 'me') filter.assignedUser = user._id;
    else if (mongoose.isValidObjectId(query.assignee)) filter.assignedUser = new mongoose.Types.ObjectId(query.assignee);
  }

  if (query.dateFrom || query.dateTo) {
    filter.createdAt = {};
    if (query.dateFrom) filter.createdAt.$gte = startOfDay(new Date(query.dateFrom));
    if (query.dateTo) filter.createdAt.$lte = endOfDay(new Date(query.dateTo));
  }

  const now = new Date();
  switch (query.followUp) {
    case 'today': filter.nextFollowUpAt = { $gte: startOfDay(), $lte: endOfDay() }; break;
    case 'overdue': filter.nextFollowUpAt = { $lt: now }; break;
    case 'upcoming': filter.nextFollowUpAt = { $gt: endOfDay() }; break;
    case 'none': filter.nextFollowUpAt = null; break;
    default: break;
  }

  if (query.untouched === 'true') filter.lastContactedAt = null;

  if (query.search) {
    const rx = new RegExp(escapeRegex(query.search.trim()), 'i');
    const typedPhone = /^[\d\s+()-]{7,}$/.test(query.search.trim()) ? normalisePhone(query.search) : '';
    const phoneRx = typedPhone ? [{ phone: new RegExp(escapeRegex(typedPhone)) }, { alternatePhone: new RegExp(escapeRegex(typedPhone)) }] : [];
    and.push({
      $or: [
        ...phoneRx,
        { name: rx }, { phone: rx }, { alternatePhone: rx }, { email: rx }, { city: rx }, { leadCode: rx },
        { diseaseName: rx }, { diseaseCategory: rx }, { hospitalName: rx }, { doctorName: rx }, { referralAgent: rx },
        { company: rx }, { campaignName: rx }, { adName: rx }, { formName: rx }, { metaLeadgenId: rx }, { tags: rx },
      ],
    });
  }
  if (and.length) filter.$and = and;
  return filter;
};

const EYE_CARE_FIELDS = [
  'age', 'gender', 'service', 'diseaseCategory', 'diseaseName', 'appointmentType', 'appointmentAt', 'surgeryAt', 'surgeryCost',
  'paymentMode', 'insuranceProvider', 'hospitalName', 'doctorName', 'referralAgent',
];
const pickEyeCare = (body) => {
  const out = {};
  for (const f of EYE_CARE_FIELDS) if (body[f] !== undefined) out[f] = body[f];
  if (!out.diseaseCategory && out.service) out.diseaseCategory = categoryForService(out.service);
  return out;
};

const SORTS = {
  newest: { createdAt: -1 },
  oldest: { createdAt: 1 },
  updated: { updatedAt: -1 },
  followup: { nextFollowUpAt: 1 },
  value: { dealValue: -1 },
  name: { name: 1 },
  appointment: { appointmentAt: 1 },
  surgery: { surgeryAt: 1 },
};

// Date sorts: earliest first, leads without the date last (see getLeads)
const DATE_SORTS = { followup: 'nextFollowUpAt', appointment: 'appointmentAt', surgery: 'surgeryAt' };

const resolveAssignee = async (userId) => {
  if (!userId) return null;
  const u = await User.findById(userId);
  if (!u || !u.isActive) throw new BadRequestError('Selected user does not exist or is inactive');
  return u;
};

const applyStageSideEffects = async (lead, newStatus, user) => {
  const settings = await Settings.get();
  const stage = settings.stages.find((s) => s.name === newStatus);
  if (!stage) throw new BadRequestError(`Unknown stage "${newStatus}". Configure it in Settings first.`);
  if (stage.category === 'won' && !lead.wonAt) lead.wonAt = new Date();
  if (stage.category !== 'won') lead.wonAt = null;
  if (stage.category !== 'open') lead.nextFollowUpAt = null;
  return stage;
};

// ── CSV import ──────────────────────────────────────────────────────────────

function splitLine(line, sep) {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { current += '"'; i++; } else inQuotes = !inQuotes;
    } else if (ch === sep && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function parseDelimited(content) {
  const lines = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').filter((l) => l.trim());
  if (lines.length < 2) return [];
  const sep = lines[0].includes('\t') ? '\t' : ',';
  const headers = splitLine(lines[0], sep).map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const values = splitLine(line, sep);
    const row = {};
    headers.forEach((h, i) => { row[h] = (values[i] || '').trim(); });
    return row;
  });
}

// Accepts Meta Lead Ads exports and generic CSVs (Name, Phone, Email, City, Source, ...).
const pick = (row, ...keys) => {
  const lower = Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase().trim(), v]));
  for (const k of keys) if (lower[k]) return lower[k];
  return '';
};

function mapCSVRowToLead(row) {
  const metaLeadgenId = pick(row, 'id', 'leadgen_id').replace(/^l:/, '');
  const phone = normalisePhone(pick(row, 'phone_number', 'phone', 'mobile', 'mobile number', 'contact', 'contact number'));
  const name = pick(row, 'full_name', 'name', 'full name', 'customer name', 'lead name') || 'Anonymous User';
  const createdRaw = pick(row, 'created_time', 'created at', 'date', 'createdat');
  const createdAt = createdRaw && !Number.isNaN(new Date(createdRaw).getTime()) ? new Date(createdRaw) : new Date();

  const customFields = {};
  if (row.platform) customFields.platform = row.platform;

  const service = pick(row, 'service', 'treatment', 'which_treatment_are_you_looking_for?', 'which_service_are_you_looking_for?');
  const diseaseCategory = pick(row, 'disease category', 'disease_category', 'category').toUpperCase() || categoryForService(service);
  const ageRaw = parseInt(pick(row, 'age', 'your_age', 'what_is_your_age?'), 10);
  const parseDate = (v) => (v && !Number.isNaN(new Date(v).getTime()) ? new Date(v) : null);

  const tags = pick(row, 'tags').split(/[;|]/).map((t) => t.trim()).filter(Boolean);

  return {
    metaLeadgenId: /^\d{6,}$/.test(metaLeadgenId) ? metaLeadgenId : undefined,
    name: name.trim(),
    phone: phone || '0000000000',
    email: pick(row, 'email', 'email address', 'email_address'),
    city: pick(row, 'city', 'location'),
    address: pick(row, 'address'),
    source: pick(row, 'source', 'lead source') || (pick(row, 'campaign_name', 'form_name') ? 'Meta Ads' : 'Walk-in'),
    age: Number.isFinite(ageRaw) && ageRaw > 0 && ageRaw <= 120 ? ageRaw : null,
    gender: pick(row, 'gender'),
    service,
    diseaseCategory,
    diseaseName: pick(row, 'disease', 'name of the disease', 'disease name', 'disease_name'),
    appointmentType: pick(row, 'type of appointment', 'appointment type', 'appointment_type'),
    appointmentAt: parseDate(pick(row, 'date of appointment', 'appointment date', 'appointment_date')),
    surgeryAt: parseDate(pick(row, 'date of surgery', 'surgery date', 'surgery_date')),
    paymentMode: pick(row, 'mode of payment', 'payment mode', 'payment_mode'),
    hospitalName: pick(row, 'hospital', 'name of hospital', 'hospital name'),
    doctorName: pick(row, 'doctor', 'name of doctor', 'doctor name'),
    referralAgent: pick(row, 'referral agent', 'referral_agent', 'referred by'),
    campaignName: pick(row, 'campaign_name', 'campaign'),
    adName: pick(row, 'ad_name'),
    formName: pick(row, 'form_name'),
    tags,
    leadStatus: 'New',
    customFields,
    createdAt,
    updatedAt: createdAt,
    notes: [],
    history: [{ status: 'New', changedBy: 'System (CSV Import)', changedAt: createdAt, comment: 'Lead imported via CSV upload' }],
  };
}

// ── Controllers ─────────────────────────────────────────────────────────────

export const createLead = asyncHandler(async (req, res) => {
  dropAgentHidden(req.user, req.body);
  const body = req.body;
  const phone = normalisePhone(body.phone);

  const existing = await Lead.findOne({ phone });
  if (existing) {
    // Repeat enquiry: count it and log it on the original lead instead of creating a duplicate.
    existing.enquiryCount = (existing.enquiryCount || 1) + 1;
    await existing.save();
    await logActivity({ lead: existing, user: req.user, type: 'enquiry', message: `Repeat enquiry via ${body.source || 'Meta Ads'}` });
    // Do not reveal another executive's lead to a sales executive
    const mine = isManagerOrAdmin(req.user) || String(existing.assignedUser) === String(req.user._id);
    throw new BadRequestError(mine
      ? `A lead with phone number ${phone} already exists (${existing.name}). Logged as a repeat enquiry.`
      : `This phone number is already in the CRM. Please ask your admin to assign it to you.`);
  }

  const lead = new Lead({
    name: body.name,
    phone,
    alternatePhone: body.alternatePhone || '',
    email: body.email || '',
    company: body.company || '',
    city: body.city || '',
    state: body.state || '',
    address: body.address || '',
    source: body.source || 'Meta Ads',
    campaignName: body.campaignName || '',
    adName: body.adName || '',
    formName: body.formName || '',
    priority: body.priority || 'Medium',
    tags: body.tags || [],
    dealValue: body.dealValue || 0,
    nextFollowUpAt: body.nextFollowUpAt || null,
    customFields: body.customFields || {},
    ...pickEyeCare(body),
    createdByUser: req.user._id,
    leadStatus: 'New',
    history: [{ status: 'New', changedBy: actorName(req.user), comment: 'Lead manually created from CRM panel' }],
  });

  // Assignment: explicit user > agent creating it for themselves > auto-assign rules
  let assignee = null;
  if (body.assignedUser && isManagerOrAdmin(req.user)) assignee = await resolveAssignee(body.assignedUser);
  else if (!isManagerOrAdmin(req.user)) assignee = req.user;

  if (assignee) {
    lead.assignedUser = assignee._id;
    lead.assignedTo = assignee.name || assignee.username;
    lead.$locals.assignedBy = actorName(req.user);
    lead.$locals.actorId = req.user._id;
  } else {
    await applyAutoAssign(lead);
  }

  await lead.save();
  await logActivity({ lead, user: req.user, type: 'lead_created', message: `Lead created (source: ${lead.source})` });

  if (lead.nextFollowUpAt) {
    await Task.create({
      title: `Follow up with ${lead.name}`,
      type: 'Follow Up',
      dueAt: lead.nextFollowUpAt,
      lead: lead._id,
      // Unassigned lead: give the task to whoever created it so it shows in someone's list
      assignedUser: lead.assignedUser || req.user._id,
      createdBy: req.user._id,
    });
  }

  return sendSuccess(res, 'Lead created successfully', lead, 201);
});

// GET /api/leads/ad-names: Meta ad names on the leads this user can see, with lead counts (for the "Ad" filter)
export const getAdNames = asyncHandler(async (req, res) => {
  const rows = await Lead.aggregate([
    { $match: { ...leadScope(req.user), adName: { $nin: [null, ''] } } },
    { $group: { _id: '$adName', count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
    { $limit: 500 },
  ]);
  return sendSuccess(res, 'Ad names', rows.map((r) => ({ name: r._id, count: r.count })));
});

export const getLeads = asyncHandler(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const filter = buildLeadFilter(req.query, req.user);
  const sort = (req.query.sort === 'value' && !isManagerOrAdmin(req.user) ? null : SORTS[req.query.sort]) || SORTS.newest;
  const skip = (page - 1) * limit;

  let totalLeads;
  let leads;
  const dateField = DATE_SORTS[req.query.sort];
  if (dateField) {
    // Earliest date first, and leads without that date at the end. (MongoDB would put empty dates first.)
    const withDate = { $and: [filter, { [dateField]: { $ne: null } }] };
    const withoutDate = { $and: [filter, { [dateField]: null }] };
    const [total, dated] = await Promise.all([Lead.countDocuments(filter), Lead.countDocuments(withDate)]);
    totalLeads = total;
    const first = skip < dated
      ? await Lead.find(withDate).select('-history -notes').sort({ [dateField]: 1, _id: 1 }).skip(skip).limit(limit).lean()
      : [];
    const rest = limit - first.length;
    const second = rest > 0
      ? await Lead.find(withoutDate).select('-history -notes').sort({ createdAt: -1 }).skip(Math.max(0, skip - dated)).limit(rest).lean()
      : [];
    leads = [...first, ...second];
  } else {
    [totalLeads, leads] = await Promise.all([
      Lead.countDocuments(filter),
      Lead.find(filter).select('-history -notes').sort(sort).skip(skip).limit(limit).lean(),
    ]);
  }

  return sendSuccess(res, 'Leads retrieved successfully', {
    leads,
    pagination: { totalLeads, currentPage: page, totalPages: Math.max(1, Math.ceil(totalLeads / limit)), limit },
  });
});

export const getLeadById = asyncHandler(async (req, res) => {
  const lead = await findAccessibleLead(req.user, req.params.id);
  return sendSuccess(res, 'Lead details retrieved successfully', lead);
});

const EDITABLE_FIELDS = [
  'name', 'phone', 'alternatePhone', 'email', 'company', 'city', 'state', 'address', 'source',
  'campaignName', 'adName', 'formName', 'priority', 'tags', 'dealValue', 'lostReason', 'nextFollowUpAt', 'customFields',
  ...EYE_CARE_FIELDS,
];

export const updateLead = asyncHandler(async (req, res) => {
  dropAgentHidden(req.user, req.body);
  const lead = await findAccessibleLead(req.user, req.params.id);
  const changed = [];

  for (const field of EDITABLE_FIELDS) {
    if (req.body[field] === undefined) continue;
    if (field === 'nextFollowUpAt') continue; // handled below through the follow-up task
    let value = req.body[field];
    if (field === 'phone') {
      value = normalisePhone(value);
      if (value !== lead.phone) {
        const dup = await Lead.findOne({ phone: value, _id: { $ne: lead._id } });
        if (dup) throw new BadRequestError(`Another lead (${dup.name}) already uses ${value}`);
      }
    }
    if (field === 'customFields') {
      for (const [k, v] of Object.entries(value || {})) lead.customFields.set(k, String(v ?? ''));
      changed.push('customFields');
      continue;
    }
    lead[field] = value;
    changed.push(field);
  }

  // Next follow-up: move the earliest pending follow-up task, create one, or cancel it when cleared.
  let followUpNote = '';
  if (req.body.nextFollowUpAt !== undefined) {
    const due = req.body.nextFollowUpAt ? new Date(req.body.nextFollowUpAt) : null;
    const current = lead.nextFollowUpAt ? new Date(lead.nextFollowUpAt).getTime() : null;
    if ((due ? due.getTime() : null) !== current) {
      const pending = await Task.findOne({ lead: lead._id, status: 'Pending' }).sort({ dueAt: 1 });
      if (due && pending) {
        pending.dueAt = due;
        await pending.save();
      } else if (due) {
        await Task.create({
          title: `Follow up with ${lead.name}`,
          type: 'Follow Up',
          dueAt: due,
          lead: lead._id,
          assignedUser: lead.assignedUser || req.user._id,
          createdBy: req.user._id,
        });
      } else if (pending) {
        pending.status = 'Cancelled';
        await pending.save();
      }
      const next = await Task.findOne({ lead: lead._id, status: 'Pending' }).sort({ dueAt: 1 }).select('dueAt');
      lead.nextFollowUpAt = next?.dueAt || null;
      changed.push('nextFollowUpAt');
      followUpNote = due ? `Follow-up set for ${due.toLocaleString('en-IN')}` : 'Follow-up removed';
    }
  }

  if (changed.length) {
    lead.history.push({ status: lead.leadStatus, changedBy: actorName(req.user), comment: `Updated: ${changed.join(', ')}` });
  }
  await lead.save();
  if (followUpNote) await logActivity({ lead, user: req.user, type: 'task', message: followUpNote });
  return sendSuccess(res, 'Lead updated successfully', lead);
});

export const deleteLead = asyncHandler(async (req, res) => {
  const lead = await Lead.findById(req.params.id);
  if (!lead) throw new NotFoundError('Lead not found');
  await Promise.all([
    Activity.deleteMany({ lead: lead._id }),
    Task.deleteMany({ lead: lead._id }),
    removeLeadFiles([lead._id]),
    lead.deleteOne(),
  ]);
  return sendSuccess(res, 'Lead deleted');
});

export const updateLeadStatus = asyncHandler(async (req, res) => {
  const { status, comment, lostReason, paymentMode, surgeryAt, surgeryCost } = req.body;
  const lead = await findAccessibleLead(req.user, req.params.id);
  const previous = lead.leadStatus;
  await assertCanChangeStage(req.user, previous, status);
  const stage = await applyStageSideEffects(lead, status, req.user);

  const paymentNote = await applyPaymentMode(lead, previous, status, paymentMode)
    + applySurgeryDate(lead, previous, status, surgeryAt)
    + applySurgeryCost(lead, previous, status, surgeryCost);

  if (stage.category === 'lost' && lostReason) lead.lostReason = lostReason;
  lead.history.push({
    status,
    changedBy: actorName(req.user),
    comment: (comment || `Status updated manually to ${status}`) + paymentNote,
  });
  lead.leadStatus = status;
  await lead.save();

  await logActivity({
    lead, user: req.user, type: 'status_change',
    message: `${previous} → ${status}${comment ? ` — ${comment}` : ''}${paymentNote}`,
    meta: { from: previous, to: status },
  });

  if (stage.category === 'won') metaService.notifyMetaConversion(lead).catch(() => {});

  return sendSuccess(res, `Lead status successfully updated to ${status}`, lead);
});

export const addLeadNote = asyncHandler(async (req, res) => {
  const lead = await findAccessibleLead(req.user, req.params.id);
  lead.notes.push({ message: req.body.message, author: actorName(req.user), createdAt: new Date() });
  await lead.save();
  const files = await filesForActivity(lead._id, req.body.fileIds);
  await logActivity({ lead, user: req.user, type: 'note', message: req.body.message, files });
  return sendSuccess(res, 'Note added to lead history successfully', lead);
});

export const updateLeadNote = asyncHandler(async (req, res) => {
  const lead = await findAccessibleLead(req.user, req.params.id);
  const note = lead.notes.id(req.params.noteId);
  if (!note) throw new NotFoundError(`Note with ID ${req.params.noteId} not found`);
  // Agents may edit only the notes they wrote themselves
  if (!isManagerOrAdmin(req.user) && note.author !== actorName(req.user)) throw new ForbiddenError('You can edit only your own notes');
  note.message = req.body.message;
  note.updatedAt = new Date();
  await lead.save();
  return sendSuccess(res, 'Note updated successfully', lead);
});

export const deleteLeadNote = asyncHandler(async (req, res) => {
  const lead = await findAccessibleLead(req.user, req.params.id);
  const idx = lead.notes.findIndex((n) => n._id.toString() === req.params.noteId);
  if (idx === -1) throw new NotFoundError(`Note with ID ${req.params.noteId} not found`);
  lead.notes.splice(idx, 1);
  await lead.save();
  return sendSuccess(res, 'Note deleted successfully', lead);
});

export const importLeadsFromCSV = asyncHandler(async (req, res) => {
  const rows = parseDelimited(req.body.csvContent);
  if (!rows.length) throw new BadRequestError('CSV is empty or could not be parsed');

  let inserted = 0, skipped = 0, failed = 0;
  const errors = [];

  for (const row of rows) {
    try {
      const doc = mapCSVRowToLead(row);
      const dedup = doc.metaLeadgenId ? { metaLeadgenId: doc.metaLeadgenId } : { phone: doc.phone };
      const exists = await Lead.exists(dedup);
      if (exists) { skipped++; continue; }

      const lead = new Lead(doc);
      lead.createdByUser = req.user._id;
      lead.$locals.actorId = req.user._id;
      lead.$locals.quietCreate = true; // one summary alert for the whole file, below
      if (!isManagerOrAdmin(req.user)) {
        lead.assignedUser = req.user._id;
        lead.assignedTo = actorName(req.user);
      } else {
        await applyAutoAssign(lead);
      }
      await lead.save();
      inserted++;
    } catch (err) {
      failed++;
      errors.push(err.message);
    }
  }

  if (inserted) {
    notifyAdmins('lead_created', { count: inserted, name: `${inserted} leads`, source: 'CSV import', createdBy: actorName(req.user) }, [req.user._id]);
  }
  return sendSuccess(res, 'CSV import complete', { total: rows.length, inserted, skipped, failed, errors: errors.slice(0, 5) });
});

export const assignLead = asyncHandler(async (req, res) => {
  const lead = await findAccessibleLead(req.user, req.params.id);
  const { userId, assignedTo } = req.body;

  if (userId) {
    const u = await resolveAssignee(userId);
    lead.assignedUser = u._id;
    lead.assignedTo = u.name || u.username;
  } else if (assignedTo) {
    // Legacy free-text assignment: try to match a user by username/name.
    const u = await User.findOne({ $or: [{ username: String(assignedTo).toLowerCase() }, { name: assignedTo }] });
    lead.assignedUser = u?._id || null;
    lead.assignedTo = u ? u.name || u.username : assignedTo;
  } else {
    lead.assignedUser = null;
    lead.assignedTo = null;
  }

  const msg = lead.assignedTo ? `Lead assigned to ${lead.assignedTo}` : 'Lead unassigned';
  lead.history.push({ status: lead.leadStatus, changedBy: actorName(req.user), comment: msg });
  lead.$locals.assignedBy = actorName(req.user);
  lead.$locals.actorId = req.user._id;
  await lead.save();
  await logActivity({ lead, user: req.user, type: 'assignment', message: msg });

  // Move open follow-up tasks along with the lead.
  await Task.updateMany({ lead: lead._id, status: 'Pending' }, { assignedUser: lead.assignedUser });

  return sendSuccess(res, msg, lead);
});

export const bulkAction = asyncHandler(async (req, res) => {
  const { ids, action, value } = req.body;
  const filter = { _id: { $in: ids }, ...leadScope(req.user) };
  const actor = actorName(req.user);
  let modified = 0;

  switch (action) {
    case 'assign': {
      if (!isManagerOrAdmin(req.user)) throw new ForbiddenError('Only managers can reassign leads');
      const u = value ? await resolveAssignee(value) : null;
      const name = u ? u.name || u.username : null;
      const r = await Lead.updateMany(filter, {
        $set: { assignedUser: u?._id || null, assignedTo: name, updatedAt: new Date(), ...(u ? { assignedAt: new Date(), assignedBy: actor } : {}) },
        $push: { history: { status: 'Reassigned', changedBy: actor, comment: name ? `Bulk assigned to ${name}` : 'Bulk unassigned' } },
      });
      await Task.updateMany({ lead: { $in: ids }, status: 'Pending' }, { assignedUser: u?._id || null });
      modified = r.modifiedCount;
      if (u && modified && String(u._id) !== String(req.user._id)) {
        const names = await Lead.find({ _id: { $in: ids }, assignedUser: u._id }).select('name').limit(5).lean();
        notifyUser(u._id, 'lead_assigned', {
          count: modified, name: modified === 1 ? names[0]?.name : `${modified} leads`, _id: modified === 1 ? String(names[0]?._id) : null,
          names: names.map((x) => x.name), assignedBy: actor, assignedAt: new Date(),
        });
      }
      break;
    }
    case 'status': {
      const settings = await Settings.get();
      const stage = settings.stages.find((s) => s.name === value);
      if (!stage) throw new BadRequestError('Unknown stage');
      if (!isManagerOrAdmin(req.user) && stage.category === 'won') throw new ForbiddenError(`Only an admin can mark leads as "${value}"`);
      filter.leadStatus = { $nin: await wonStageNames() }; // won leads are locked for everyone: skipped
      const set = { leadStatus: value, updatedAt: new Date() };
      // Closed Won / Closed Lost only for leads that reached "Interested"; earlier ones are skipped
      if (isGatedClose(stage)) {
        filter.leadStatus = { $nin: [...(filter.leadStatus?.$nin || []), ...stagesBeforeInterested(settings.stages)] };
      }
      if (stage.category === 'won') set.wonAt = new Date();
      if (stage.category !== 'open') set.nextFollowUpAt = null;
      const r = await Lead.updateMany(filter, {
        $set: set,
        $push: { history: { status: value, changedBy: actor, comment: `Bulk status change to ${value}` } },
      });
      modified = r.modifiedCount;
      break;
    }
    case 'addTag': {
      const r = await Lead.updateMany(filter, { $addToSet: { tags: value }, $set: { updatedAt: new Date() } });
      modified = r.modifiedCount;
      break;
    }
    case 'removeTag': {
      const r = await Lead.updateMany(filter, { $pull: { tags: value }, $set: { updatedAt: new Date() } });
      modified = r.modifiedCount;
      break;
    }
    case 'priority': {
      const r = await Lead.updateMany(filter, { $set: { priority: value, updatedAt: new Date() } });
      modified = r.modifiedCount;
      break;
    }
    case 'delete': {
      if (req.user.role !== 'admin') throw new ForbiddenError('Only admins can delete leads');
      const targets = await Lead.find(filter).select('_id');
      const leadIds = targets.map((t) => t._id);
      await Promise.all([
        Activity.deleteMany({ lead: { $in: leadIds } }),
        Task.deleteMany({ lead: { $in: leadIds } }),
        removeLeadFiles(leadIds),
      ]);
      const r = await Lead.deleteMany({ _id: { $in: leadIds } });
      modified = r.deletedCount;
      break;
    }
    default:
      throw new BadRequestError(`Unknown bulk action "${action}"`);
  }

  return sendSuccess(res, `Bulk ${action} applied to ${modified} lead(s)`, { modified });
});

const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const exportLeads = asyncHandler(async (req, res) => {
  const filter = buildLeadFilter(req.query, req.user);
  const leads = await Lead.find(filter).select('-history -notes').sort({ createdAt: -1 }).limit(50000).lean();

  const cfKeys = new Set();
  leads.forEach((l) => Object.keys(l.customFields || {}).forEach((k) => cfKeys.add(k)));
  const customKeys = [...cfKeys];

  const headers = [
    'Lead ID', 'Name', 'Age', 'Gender', 'Phone', 'Alternate Phone', 'Email', 'City', 'State', 'Address',
    'Service', 'Disease Category', 'Name of Disease', 'Type of Appointment', 'Date of Appointment', 'Date of Surgery',
    'Mode of Payment', 'Insurance Provider', 'Hospital', 'Doctor', 'Referral Agent',
    'Lead Source', 'Campaign', 'Ad', 'Form', 'Lead Stage', 'Priority', 'Tags', 'Estimated Value', 'Surgery Cost', 'Assigned To',
    'Next Follow Up', 'Last Contacted', 'Calls', 'Lost Reason', 'Won Date', 'Created At', ...customKeys,
  ];
  const lines = [headers.map(csvCell).join(',')];
  for (const l of leads) {
    lines.push([
      l.leadCode, l.name, l.age, l.gender, l.phone, l.alternatePhone, l.email, l.city, l.state, l.address,
      l.service, l.diseaseCategory, l.diseaseName, l.appointmentType, l.appointmentAt, l.surgeryAt,
      l.paymentMode, l.insuranceProvider, l.hospitalName, l.doctorName, l.referralAgent,
      l.source, l.campaignName, l.adName, l.formName, l.leadStatus, l.priority, (l.tags || []).join('; '), l.dealValue, l.surgeryCost, l.assignedTo,
      l.nextFollowUpAt, l.lastContactedAt, l.callCount, l.lostReason, l.wonAt, l.createdAt, ...customKeys.map((k) => l.customFields?.[k]),
    ].map(csvCell).join(','));
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="leads-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('\uFEFF' + lines.join('\n'));
});

export const getLeadTimeline = asyncHandler(async (req, res) => {
  const lead = await findAccessibleLead(req.user, req.params.id);
  const filter = { lead: lead._id };
  if (req.query.type) filter.type = { $in: String(req.query.type).split(',') };
  const activities = await Activity.find(filter).sort({ occurredAt: -1 }).limit(500).lean();
  return sendSuccess(res, 'Timeline retrieved', activities);
});

/** Pipeline (Kanban) view: leads grouped by stage, with counts and value. */
export const getPipeline = asyncHandler(async (req, res) => {
  const settings = await Settings.get();
  const filter = buildLeadFilter(req.query, req.user);
  const perStage = Math.min(100, parseInt(req.query.perStage, 10) || 50);

  const columns = await Promise.all(settings.stages.map(async (stage) => {
    const f = { ...filter, leadStatus: stage.name };
    const [count, value, leads] = await Promise.all([
      Lead.countDocuments(f),
      Lead.aggregate([{ $match: f }, { $group: { _id: null, total: { $sum: '$dealValue' } } }]),
      Lead.find(f).select('leadCode name phone city source priority dealValue paymentMode assignedTo nextFollowUpAt tags createdAt leadStatus age diseaseCategory diseaseName appointmentAt surgeryAt surgeryCost hospitalName')
        .sort({ updatedAt: -1 }).limit(perStage).lean(),
    ]);
    // Stage money totals are for managers and admins only
    return { stage, count, value: isManagerOrAdmin(req.user) ? value[0]?.total || 0 : 0, leads };
  }));

  return sendSuccess(res, 'Pipeline retrieved', columns);
});
