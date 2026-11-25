import { Queue, QueueEvents } from 'bullmq';
import { createRedisClient } from '../config/redis.js';

export const EMAIL_QUEUE_NAME = 'email-dispatch-queue';

export interface EmailJobData {
  scheduleId: string;
  userId: string;
  senderId: string;
  senderEmail: string;
  recipients: string[];
  subject: string;
  body: string;
  scheduledAt: string;
  rescheduleCount?: number;
}

export const emailQueue = new Queue<EmailJobData>(EMAIL_QUEUE_NAME, {
  connection: createRedisClient(),
  defaultJobOptions: {
    removeOnComplete: {
      count: 5000,
      age: 24 * 3600,
    },
    removeOnFail: {
      count: 5000,
      age: 7 * 24 * 3600,
    },
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 5000,
    },
  },
});

export const emailQueueEvents = new QueueEvents(EMAIL_QUEUE_NAME, {
  connection: createRedisClient(),
});
