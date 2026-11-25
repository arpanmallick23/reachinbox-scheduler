import { Router, Response } from 'express';
import { requireAuth, AuthenticatedRequest } from '../middlewares/auth.middleware.js';
import { elasticsearchService } from '../services/elasticsearch.service.js';
import { EmailStatus } from '../db/prisma.js';

export const emailSearchRouter = Router();

emailSearchRouter.get('/emails/search', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const { q, status, recipientEmail, page, limit } = req.query;

  try {
    const results = await elasticsearchService.searchEmails(
      req.user!.userId,
      typeof q === 'string' ? q : undefined,
      typeof status === 'string' ? (status as EmailStatus) : undefined,
      typeof recipientEmail === 'string' ? recipientEmail : undefined,
      page ? parseInt(page as string, 10) : 1,
      limit ? parseInt(limit as string, 10) : 20
    );

    res.status(200).json(results);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Search failed' });
  }
});

emailSearchRouter.post('/emails/sync-search', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const count = await elasticsearchService.syncPostgresToElasticsearch(req.user!.userId);
    res.status(200).json({ success: true, indexedCount: count });
  } catch (err: any) {
    res.status(500).json({ error: 'Sync failed' });
  }
});

emailSearchRouter.post('/emails/indexing/reset-failed', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const { scheduleId } = req.body;
  if (!scheduleId) {
    return res.status(400).json({ error: 'scheduleId is required' });
  }

  try {
    const reset = await elasticsearchService.resetFailedIndexingEvent(scheduleId);
    res.status(200).json({ success: reset, message: reset ? 'Event reset to PENDING' : 'Event not found or not in FAILED status' });
  } catch (err: any) {
    res.status(500).json({ error: 'Reset failed' });
  }
});
