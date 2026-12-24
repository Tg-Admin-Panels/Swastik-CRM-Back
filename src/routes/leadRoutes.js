import express from 'express';
import validate from '../middlewares/validate.js';
import { protect, requireRole } from '../middlewares/auth.js';
import * as L from '../controllers/leadController.js';
import * as A from '../controllers/activityController.js';
import * as F from '../controllers/fileController.js';
import * as S from './schemas.js';
import { z } from 'zod';

const router = express.Router();
router.use(protect);

const fileParams = z.object({ params: z.object({ id: S.objectId, fileId: S.objectId }) });
const idOnly = z.object({ params: S.idParams });

// Collection-level routes first (before /:id)
router.get('/', L.getLeads);
router.post('/', validate(S.createLeadSchema), L.createLead);
// Bulk data in or out is for managers and admins only (sales executives work lead by lead)
router.get('/export', requireRole('admin'), L.exportLeads);
router.get('/pipeline', L.getPipeline);
router.get('/ad-names', L.getAdNames);
router.post('/bulk', requireRole('admin'), validate(S.bulkSchema), L.bulkAction);
router.post('/import/csv', requireRole('admin'), validate(S.importSchema), L.importLeadsFromCSV);

router.get('/:id', validate(idOnly), L.getLeadById);
// Agents: next follow-up only; all other lead details are admin-only
// Agents may edit their leads' details; deleting a lead (or a note, or a file) stays admin-only
router.patch('/:id', validate(S.updateLeadSchema), L.updateLead);
router.delete('/:id', requireRole('admin'), validate(idOnly), L.deleteLead);
router.patch('/:id/status', validate(S.statusSchema), L.updateLeadStatus);
router.patch('/:id/assign', requireRole('admin'), validate(S.assignSchema), L.assignLead);
router.get('/:id/timeline', validate(idOnly), L.getLeadTimeline);

router.post('/:id/notes', validate(S.noteSchema), L.addLeadNote);
// Agents can add notes; only admins edit or delete them
router.patch('/:id/notes/:noteId', validate(S.noteEditSchema), L.updateLeadNote); // agents: own notes only
router.delete('/:id/notes/:noteId', requireRole('admin'), validate(S.noteDeleteSchema), L.deleteLeadNote);

// Communication
router.post('/:id/call', validate(idOnly), A.initiateCall);
router.post('/:id/calls', validate(S.callLogSchema), A.logCall);
router.post('/:id/whatsapp', validate(S.messageSchema), A.sendWhatsApp);
router.post('/:id/email', validate(S.messageSchema), A.sendLeadEmail);
router.post('/:id/activities', validate(S.genericActivitySchema), A.logGenericActivity);

// Files
router.get('/:id/files', validate(idOnly), F.listFiles);
// Files go from the browser straight to Cloudinary: get a signature, upload, then record the files here
router.post('/:id/files/sign', validate(idOnly), F.signUpload);
router.post('/:id/files/cloud', validate(idOnly), F.registerCloudFiles);
router.get('/:id/files/:fileId', validate(fileParams), F.downloadFile);
router.delete('/:id/files/:fileId', requireRole('admin'), validate(fileParams), F.deleteFile);

export default router;
