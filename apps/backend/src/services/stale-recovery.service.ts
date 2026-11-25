import { prisma, EmailStatus, DeliveryAttemptStatus } from '../db/prisma.js';
import { emailQueue } from '../queue/email.queue.js';

// Jobs stuck in PROCESSING past this threshold are considered abandoned by crashed workers
const STALE_PROCESSING_THRESHOLD_MS = 60000;
const MAX_STALE_RECOVERY_ATTEMPTS = 3;

export class StaleRecoveryService {
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private queue: any;

  constructor(customQueue?: any) {
    this.queue = customQueue || emailQueue;
  }

  start(intervalMs = 30000): void {
    if (this.isRunning) return;
    this.isRunning = true;
    this.timer = setInterval(async () => {
      try {
        await this.recoverStaleProcessingEmails();
      } catch (err) {
        console.error('Error during stale processing recovery tick:', err);
      }
    }, intervalMs);
    console.log('Stale processing recovery service started');
  }

  stop(): void {
    this.isRunning = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // Identifies and recovers emails stuck in PROCESSING due to worker crashes
  // Uses atomic conditional update to guarantee multiple recovery runners never double-claim
  async recoverStaleProcessingEmails(customThresholdMs = STALE_PROCESSING_THRESHOLD_MS): Promise<number> {
    const thresholdDate = new Date(Date.now() - customThresholdMs);

    // Find stale schedules
    const staleSchedules = await prisma.emailSchedule.findMany({
      where: {
        status: EmailStatus.PROCESSING,
        processingStartedAt: { lte: thresholdDate },
      },
      include: {
        deliveryAttempts: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        recipients: true,
        sender: true,
      },
      take: 20,
    });

    if (staleSchedules.length === 0) return 0;

    let recoveredCount = 0;

    for (const schedule of staleSchedules) {
      const lastAttempt = schedule.deliveryAttempts[0];

      // SMTP already accepted the email: mark SENT so we don't send twice
      if (lastAttempt && lastAttempt.status === DeliveryAttemptStatus.SUCCESS && lastAttempt.etherealMessageId) {
        const updated = await prisma.$executeRaw`
          UPDATE "EmailSchedule"
          SET "status" = 'SENT'::"EmailStatus",
              "sentAt" = ${lastAttempt.createdAt},
              "version" = "version" + 1,
              "updatedAt" = NOW()
          WHERE "id" = ${schedule.id}
            AND "status" = 'PROCESSING'::"EmailStatus"
            AND "version" = ${schedule.version};
        `;
        if (updated > 0) recoveredCount++;
        continue;
      }

      // Check recovery attempt count to prevent infinite recovery loops
      const attemptCount = await prisma.emailDeliveryAttempt.count({
        where: { emailScheduleId: schedule.id },
      });

      if (attemptCount >= MAX_STALE_RECOVERY_ATTEMPTS) {
        // Exceeded allowed recoveries -> mark FAILED
        await prisma.$executeRaw`
          UPDATE "EmailSchedule"
          SET "status" = 'FAILED'::"EmailStatus",
              "failedAt" = NOW(),
              "failureReason" = 'Exceeded maximum crash recovery attempts during processing',
              "version" = "version" + 1,
              "updatedAt" = NOW()
          WHERE "id" = ${schedule.id}
            AND "status" = 'PROCESSING'::"EmailStatus"
            AND "version" = ${schedule.version};
        `;
        continue;
      }

      // Record crash recovery attempt audit
      await prisma.emailDeliveryAttempt.create({
        data: {
          emailScheduleId: schedule.id,
          attemptNumber: attemptCount + 1,
          status: DeliveryAttemptStatus.FAILED,
          errorDetails: `Worker crashed or stalled during execution. Reverting to SCHEDULED for retry.`,
        },
      });

      // Revert from PROCESSING back to SCHEDULED
      const reverted = await prisma.$executeRaw`
        UPDATE "EmailSchedule"
        SET "status" = 'SCHEDULED'::"EmailStatus",
            "processingStartedAt" = NULL,
            "version" = "version" + 1,
            "updatedAt" = NOW()
        WHERE "id" = ${schedule.id}
          AND "status" = 'PROCESSING'::"EmailStatus"
          AND "version" = ${schedule.version};
      `;

      if (reverted > 0) {
        // Re-enqueue into BullMQ using versioned job ID
        const nextVersion = schedule.version + 1;
        await this.queue.add(
          'EMAIL_SCHEDULED',
          {
            scheduleId: schedule.id,
            userId: schedule.userId,
            senderId: schedule.senderId,
            senderEmail: schedule.sender.email,
            recipients: schedule.recipients.map((r) => r.email),
            subject: schedule.subject,
            body: schedule.body,
            scheduledAt: new Date().toISOString(),
            rescheduleCount: nextVersion,
          },
          {
            jobId: `${schedule.id}-recovery-v${nextVersion}`,
            delay: 0,
          }
        );
        recoveredCount++;
      }
    }

    return recoveredCount;
  }
}

export const staleRecoveryService = new StaleRecoveryService();
