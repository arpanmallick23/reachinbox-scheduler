import { Worker, Job } from 'bullmq';
import { EMAIL_QUEUE_NAME, EmailJobData, emailQueue } from '../queue/email.queue.js';
import { createRedisClient } from '../config/redis.js';
import { config } from '../config/env.js';
import { prisma, EmailStatus, DeliveryAttemptStatus } from '../db/prisma.js';
import {
  claimEmailScheduleForProcessing,
  transitionEmailStatus,
} from '../services/outbox.service.js';
import { markEmailScheduleSentWithIndexing } from '../services/outbox-indexing.service.js';
import { rateLimiterService } from '../services/rate-limiter.service.js';
import { mailerService } from '../services/mailer.service.js';
import { slackService } from '../services/slack.service.js';
import { elasticsearchService } from '../services/elasticsearch.service.js';

export function createEmailWorker(customRedis?: any): Worker<EmailJobData> {
  const workerRedis = customRedis || createRedisClient();

  const worker = new Worker<EmailJobData>(
    EMAIL_QUEUE_NAME,
    async (job: Job<EmailJobData>) => {
      const { scheduleId, senderEmail, recipients, subject, body } = job.data;

      const schedule = await prisma.emailSchedule.findUnique({
        where: { id: scheduleId },
        include: { sender: true },
      });

      if (!schedule) {
        return;
      }

      if (schedule.status === EmailStatus.SENT || schedule.status === EmailStatus.FAILED) {
        return;
      }

      // Claim row before doing any work
      const claimed = await claimEmailScheduleForProcessing(scheduleId, schedule.version);
      if (!claimed) {
        return;
      }

      const hourlyLimit = schedule.sender.hourlyLimit || config.rateLimit.defaultHourlyPerSender;
      const minIntervalMs = schedule.sender.minIntervalMs || config.rateLimit.defaultMinIntervalMs;

      const rateCheck = await rateLimiterService.checkAndAcquire(
        senderEmail,
        `${scheduleId}-${job.attemptsMade}-${job.data.rescheduleCount || 0}`,
        hourlyLimit,
        minIntervalMs
      );

      if (!rateCheck.allowed) {
        const nextEligibleTime = new Date(Date.now() + rateCheck.delayMs);

        const attemptCount = await prisma.emailDeliveryAttempt.count({
          where: { emailScheduleId: scheduleId },
        });

        await prisma.emailDeliveryAttempt.create({
          data: {
            emailScheduleId: scheduleId,
            attemptNumber: attemptCount + 1,
            status: DeliveryAttemptStatus.RATE_LIMITED,
            errorDetails: `Throttled: ${rateCheck.reason}. Rescheduled in ${rateCheck.delayMs}ms.`,
          },
        });

        await transitionEmailStatus(
          scheduleId,
          EmailStatus.PROCESSING,
          EmailStatus.SCHEDULED,
          schedule.version + 1,
          { scheduledAt: nextEligibleTime }
        );

        if (rateCheck.reason === 'HOURLY_LIMIT_EXCEEDED') {
          slackService.notifyHourlyRateLimitExceeded(
            senderEmail,
            hourlyLimit,
            nextEligibleTime
          ).catch((e) => console.error('Slack alert error:', e));
        }

        const nextRescheduleCount = (job.data.rescheduleCount || 0) + 1;
        await emailQueue.add(
          'EMAIL_SCHEDULED',
          {
            ...job.data,
            scheduledAt: nextEligibleTime.toISOString(),
            rescheduleCount: nextRescheduleCount,
          },
          {
            jobId: `${scheduleId}-v${nextRescheduleCount}`,
            delay: rateCheck.delayMs,
          }
        );

        return;
      }

      const attemptNumber =
        (await prisma.emailDeliveryAttempt.count({
          where: { emailScheduleId: scheduleId },
        })) + 1;

      try {
        const result = await mailerService.sendMail(senderEmail, recipients, subject, body);

        await prisma.emailDeliveryAttempt.create({
          data: {
            emailScheduleId: scheduleId,
            attemptNumber,
            status: DeliveryAttemptStatus.SUCCESS,
            etherealMessageId: result.messageId,
            previewUrl: result.previewUrl,
            durationMs: result.durationMs,
          },
        });

        const indexingDoc = {
          id: scheduleId,
          userId: schedule.userId,
          senderId: schedule.senderId,
          senderEmail,
          recipientEmails: recipients,
          subject,
          body,
          status: EmailStatus.SENT,
          scheduledAt: schedule.scheduledAt.toISOString(),
          sentAt: new Date().toISOString(),
          previewUrl: result.previewUrl,
          updatedAt: new Date().toISOString(),
        };

        await markEmailScheduleSentWithIndexing(
          scheduleId,
          schedule.version + 1,
          JSON.stringify(indexingDoc)
        );

        elasticsearchService.indexEmailSchedule(indexingDoc).catch(() => {});
      } catch (err: any) {
        await prisma.emailDeliveryAttempt.create({
          data: {
            emailScheduleId: scheduleId,
            attemptNumber,
            status: DeliveryAttemptStatus.FAILED,
            errorDetails: err?.message || 'SMTP transmission failure',
          },
        });

        const maxRetries = job.opts.attempts || 3;
        // BullMQ attemptsMade is 0-indexed during execution
        const isTerminalAttempt = job.attemptsMade + 1 >= maxRetries;

        if (isTerminalAttempt) {
          await transitionEmailStatus(
            scheduleId,
            EmailStatus.PROCESSING,
            EmailStatus.FAILED,
            schedule.version + 1,
            { failureReason: err?.message || 'Exhausted retry attempts' }
          );
        } else {
          // Revert to SCHEDULED so BullMQ's next attempt can claim it
          await transitionEmailStatus(
            scheduleId,
            EmailStatus.PROCESSING,
            EmailStatus.SCHEDULED,
            schedule.version + 1
          );
        }

        throw err;
      }
    },
    {
      connection: workerRedis,
      concurrency: config.worker.concurrency,
      lockDuration: 30000,
      stalledInterval: 30000,
      maxStalledCount: 2,
    }
  );

  return worker;
}
