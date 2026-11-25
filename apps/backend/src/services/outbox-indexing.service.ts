import { prisma, EmailStatus, Prisma } from '../db/prisma.js';
import { assertValidTransition } from './email-status.service.js';

// Mark SENT and stage search indexing in one database transaction
export async function markEmailScheduleSentWithIndexing(
  id: string,
  expectedVersion: number,
  indexingDoc: any
): Promise<boolean> {
  assertValidTransition(EmailStatus.PROCESSING, EmailStatus.SENT);

  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const updated = await tx.$executeRaw`
      UPDATE "EmailSchedule"
      SET "status" = 'SENT'::"EmailStatus",
          "sentAt" = NOW(),
          "version" = "version" + 1,
          "updatedAt" = NOW()
      WHERE "id" = ${id}
        AND "status" = 'PROCESSING'::"EmailStatus"
        AND "version" = ${expectedVersion};
    `;

    if (updated === 0) {
      return false;
    }

    await tx.indexingEvent.upsert({
      where: { scheduleId: id },
      create: {
        scheduleId: id,
        payload: indexingDoc,
        status: 'PENDING',
        attempts: 0,
        nextRetryAt: new Date(),
      },
      update: {
        payload: indexingDoc,
        status: 'PENDING',
        nextRetryAt: new Date(),
      },
    });

    return true;
  });
}
