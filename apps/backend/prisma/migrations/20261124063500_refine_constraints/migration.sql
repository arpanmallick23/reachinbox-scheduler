-- DropIndex
DROP INDEX "User_email_idx";

-- DropIndex
DROP INDEX "User_googleId_idx";

-- CreateIndex
CREATE UNIQUE INDEX "EmailDeliveryAttempt_emailScheduleId_attemptNumber_key" ON "EmailDeliveryAttempt"("emailScheduleId", "attemptNumber");
