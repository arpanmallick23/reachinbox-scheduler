import { Router, Response } from 'express';
import { requireAuth, AuthenticatedRequest } from '../middlewares/auth.middleware.js';
import { prisma, EmailStatus } from '../db/prisma.js';
import { createEmailScheduleWithOutbox } from '../services/outbox.service.js';
import { z } from 'zod';

export const emailRouter = Router();

const scheduleInputSchema = z.object({
  senderId: z.string().uuid(),
  recipientEmails: z.array(z.string().email()).min(1),
  subject: z.string().min(1).max(255),
  body: z.string().min(1),
  scheduledAt: z.string().datetime(),
  hourlyLimit: z.number().int().positive().optional(),
  minIntervalMs: z.number().int().nonnegative().optional(),
});

emailRouter.post('/emails/schedule', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const parseResult = scheduleInputSchema.safeParse(req.body);
  if (!parseResult.success) {
    return res.status(400).json({ error: parseResult.error.errors[0]?.message || 'Invalid input' });
  }

  const { senderId, recipientEmails, subject, body, scheduledAt, hourlyLimit, minIntervalMs } = parseResult.data;

  try {
    if (hourlyLimit || minIntervalMs) {
      await prisma.emailSender.updateMany({
        where: { id: senderId, userId: req.user!.userId },
        data: {
          hourlyLimit: hourlyLimit ?? undefined,
          minIntervalMs: minIntervalMs ?? undefined,
        },
      });
    }

    const { scheduleId, outboxEventId } = await createEmailScheduleWithOutbox({
      userId: req.user!.userId,
      senderId,
      recipientEmails,
      subject,
      body,
      scheduledAt: new Date(scheduledAt),
    });

    res.status(201).json({
      success: true,
      scheduleId,
      outboxEventId,
      message: 'Email scheduled successfully via transactional outbox',
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to schedule email' });
  }
});

emailRouter.get('/emails/scheduled', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const page = parseInt((req.query.page as string) || '1', 10);
  const limit = parseInt((req.query.limit as string) || '15', 10);
  const skip = (page - 1) * limit;

  try {
    const where = {
      userId: req.user!.userId,
      status: { in: [EmailStatus.SCHEDULED, EmailStatus.PROCESSING] },
    };

    const [total, items] = await Promise.all([
      prisma.emailSchedule.count({ where }),
      prisma.emailSchedule.findMany({
        where,
        skip,
        take: limit,
        orderBy: { scheduledAt: 'asc' },
        include: {
          recipients: true,
          sender: true,
          deliveryAttempts: { orderBy: { createdAt: 'desc' }, take: 1 },
        },
      }),
    ]);

    res.status(200).json({
      data: items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch scheduled emails' });
  }
});

emailRouter.get('/emails/sent', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const page = parseInt((req.query.page as string) || '1', 10);
  const limit = parseInt((req.query.limit as string) || '15', 10);
  const skip = (page - 1) * limit;

  try {
    const where = {
      userId: req.user!.userId,
      status: { in: [EmailStatus.SENT, EmailStatus.FAILED] },
    };

    const [total, items] = await Promise.all([
      prisma.emailSchedule.count({ where }),
      prisma.emailSchedule.findMany({
        where,
        skip,
        take: limit,
        orderBy: { updatedAt: 'desc' },
        include: {
          recipients: true,
          sender: true,
          deliveryAttempts: { orderBy: { createdAt: 'desc' }, take: 1 },
        },
      }),
    ]);

    res.status(200).json({
      data: items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch sent emails' });
  }
});

emailRouter.get('/senders', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const senders = await prisma.emailSender.findMany({
      where: { userId: req.user!.userId },
      orderBy: { createdAt: 'asc' },
    });
    res.status(200).json({ senders });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch senders' });
  }
});
