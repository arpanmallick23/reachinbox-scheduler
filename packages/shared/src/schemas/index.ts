import { z } from 'zod';

export const scheduleEmailSchema = z.object({
  recipientEmail: z.string().trim().email({ message: 'Valid recipient email is required' }),
  subject: z.string().trim().min(1, { message: 'Subject cannot be empty' }).max(255),
  body: z.string().trim().min(1, { message: 'Body cannot be empty' }),
  scheduledAt: z.string().datetime({ message: 'Must be an ISO 8601 UTC date string' }).refine(
    (val) => new Date(val).getTime() > Date.now() - 60000,
    { message: 'Scheduled time cannot be in the past' }
  ),
});

export type ScheduleEmailInput = z.infer<typeof scheduleEmailSchema>;

export const emailSearchQuerySchema = z.object({
  q: z.string().optional(),
  status: z.enum(['SCHEDULED', 'PROCESSING', 'SENT', 'FAILED']).optional(),
  recipientEmail: z.string().optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});

export type EmailSearchQueryInput = z.infer<typeof emailSearchQuerySchema>;
