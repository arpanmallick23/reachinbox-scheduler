import { emailQueue } from '../queue/email.queue.js';
import { processOutboxBatch, OutboxEventRecord } from '../services/outbox.service.js';

export class OutboxDispatcher {
  private isRunning = false;
  private pollIntervalMs = 1000;
  private timer: NodeJS.Timeout | null = null;

  start(): void {
    if (this.isRunning) return;
    this.isRunning = true;
    this.scheduleNext(0);
    console.log('Outbox dispatcher started');
  }

  stop(): void {
    this.isRunning = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    console.log('Outbox dispatcher stopped');
  }

  private scheduleNext(delayMs: number): void {
    if (!this.isRunning) return;
    this.timer = setTimeout(async () => {
      try {
        const count = await this.tick();
        const nextDelay = count > 0 ? 50 : this.pollIntervalMs;
        this.scheduleNext(nextDelay);
      } catch (err) {
        console.error('Outbox dispatcher tick error:', err);
        this.scheduleNext(3000);
      }
    }, delayMs);
  }

  async tick(): Promise<number> {
    return processOutboxBatch(async (events: OutboxEventRecord[]) => {
      for (const event of events) {
        const payload = event.payload;
        const scheduledTime = new Date(payload.scheduledAt).getTime();
        const delay = Math.max(0, scheduledTime - Date.now());

        // Deduplicate in BullMQ using the schedule ID
        await emailQueue.add('EMAIL_SCHEDULED', payload, {
          jobId: event.aggregateId,
          delay,
        });
      }
    });
  }
}

export const outboxDispatcher = new OutboxDispatcher();
