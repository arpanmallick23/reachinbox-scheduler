-- CreateEnum
CREATE TYPE "IndexingStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED');

-- CreateTable
CREATE TABLE "IndexingEvent" (
    "id" TEXT NOT NULL,
    "scheduleId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "IndexingStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "IndexingEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "IndexingEvent_scheduleId_key" ON "IndexingEvent"("scheduleId");

-- CreateIndex
CREATE INDEX "IndexingEvent_status_nextRetryAt_idx" ON "IndexingEvent"("status", "nextRetryAt");

-- CreateIndex
CREATE INDEX "IndexingEvent_scheduleId_idx" ON "IndexingEvent"("scheduleId");
