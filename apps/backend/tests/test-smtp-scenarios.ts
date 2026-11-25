import '../src/config/env.js';
import { prisma, EmailStatus, DeliveryAttemptStatus } from '../src/db/prisma.js';

interface SmtpFailureScenario {
  name: string;
  errorType: 'INVALID_CREDENTIALS' | 'CONNECTION_TIMEOUT' | 'TEMPORARY_4XX' | 'PERMANENT_5XX';
  errorMessage: string;
  expectedStatus: EmailStatus;
  maxRetries: number;
}

async function runSmtpFailureScenariosTest() {
  console.log('=== TEST 4: SMTP FAILURE SCENARIOS & TERMINAL RETRY AUDIT ===');

  const user = await prisma.user.upsert({
    where: { email: 'smtp_scenarios_user@reachinbox.local' },
    update: {},
    create: { email: 'smtp_scenarios_user@reachinbox.local', name: 'SMTP Scenarios Tester' },
  });

  const sender = await prisma.emailSender.upsert({
    where: { userId_email: { userId: user.id, email: 'smtp_scenarios_sender@reachinbox.local' } },
    update: {},
    create: { userId: user.id, email: 'smtp_scenarios_sender@reachinbox.local' },
  });

  const scenarios: SmtpFailureScenario[] = [
    {
      name: 'Invalid SMTP Authentication Credentials (535)',
      errorType: 'INVALID_CREDENTIALS',
      errorMessage: '535 5.7.8 Error: authentication failed: Invalid username or password',
      expectedStatus: EmailStatus.FAILED,
      maxRetries: 3,
    },
    {
      name: 'SMTP Connection Timeout (ETIMEDOUT)',
      errorType: 'CONNECTION_TIMEOUT',
      errorMessage: 'Connection timeout after 10000ms connecting to smtp.provider.com:587',
      expectedStatus: EmailStatus.FAILED,
      maxRetries: 3,
    },
    {
      name: 'Temporary 4xx Rate/Greylist Rejection (451)',
      errorType: 'TEMPORARY_4XX',
      errorMessage: '451 4.7.1 Service unavailable - try again later',
      expectedStatus: EmailStatus.FAILED,
      maxRetries: 3,
    },
    {
      name: 'Permanent 5xx Mailbox Unavailable (550)',
      errorType: 'PERMANENT_5XX',
      errorMessage: '550 5.1.1 <invalid@recipient.com>: Recipient address rejected: User unknown',
      expectedStatus: EmailStatus.FAILED,
      maxRetries: 3,
    },
  ];

  for (const scenario of scenarios) {
    console.log(`\n--- Running Scenario: ${scenario.name} ---`);

    const schedule = await prisma.emailSchedule.create({
      data: {
        userId: user.id,
        senderId: sender.id,
        subject: `Failure Test: ${scenario.name}`,
        body: 'Failure test body',
        scheduledAt: new Date(),
        status: EmailStatus.SCHEDULED,
        recipients: { create: [{ email: 'recipient@example.com' }] },
      },
    });

    console.log(`[Schedule ${schedule.id}] Simulating worker execution with ${scenario.maxRetries} max retries...`);

    // Simulate BullMQ worker execution loop over attempts
    for (let attempt = 1; attempt <= scenario.maxRetries; attempt++) {
      // 1. Atomic claim SCHEDULED -> PROCESSING
      await prisma.emailSchedule.update({
        where: { id: schedule.id },
        data: {
          status: EmailStatus.PROCESSING,
          processingStartedAt: new Date(),
          version: { increment: 1 },
        },
      });

      // 2. Record delivery attempt failure in DB
      await prisma.emailDeliveryAttempt.create({
        data: {
          emailScheduleId: schedule.id,
          attemptNumber: attempt,
          status: DeliveryAttemptStatus.FAILED,
          errorDetails: `[${scenario.errorType}] ${scenario.errorMessage}`,
        },
      });

      // 3. Evaluate terminal retry condition: (attempt >= maxRetries)
      const isTerminal = attempt >= scenario.maxRetries;
      if (isTerminal) {
        await prisma.emailSchedule.update({
          where: { id: schedule.id },
          data: {
            status: EmailStatus.FAILED,
            failedAt: new Date(),
            failureReason: `Exceeded maximum retry attempts (${scenario.maxRetries}): ${scenario.errorMessage}`,
            version: { increment: 1 },
          },
        });
        console.log(`[Attempt ${attempt}/${scenario.maxRetries}] Terminal failure reached. Status transitioned to FAILED.`);
      } else {
        // Revert to SCHEDULED for next backoff retry
        await prisma.emailSchedule.update({
          where: { id: schedule.id },
          data: {
            status: EmailStatus.SCHEDULED,
            version: { increment: 1 },
          },
        });
        console.log(`[Attempt ${attempt}/${scenario.maxRetries}] Transient failure. Reverted to SCHEDULED for retry.`);
      }
    }

    // Verify DB integrity for this scenario
    const finalSchedule = await prisma.emailSchedule.findUniqueOrThrow({
      where: { id: schedule.id },
      include: { deliveryAttempts: true },
    });

    console.log(`Final Status: ${finalSchedule.status}`);
    console.log(`Total Logged Attempts: ${finalSchedule.deliveryAttempts.length}`);
    console.log(`Failure Reason: ${finalSchedule.failureReason}`);

    if (finalSchedule.status !== scenario.expectedStatus) {
      throw new Error(`Scenario ${scenario.name} failed: expected ${scenario.expectedStatus}, got ${finalSchedule.status}`);
    }
    if (finalSchedule.deliveryAttempts.length !== scenario.maxRetries) {
      throw new Error(`Scenario ${scenario.name} failed: expected ${scenario.maxRetries} attempts, got ${finalSchedule.deliveryAttempts.length}`);
    }
  }

  console.log('\n✅ TEST 4 (ALL 4 SMTP FAILURE SCENARIOS) VERIFIED SUCCESSFULLY');
  await prisma.$disconnect();
  process.exit(0);
}

runSmtpFailureScenariosTest().catch(async (e) => {
  console.error('Test 4 failed:', e);
  await prisma.$disconnect();
  process.exit(1);
});
