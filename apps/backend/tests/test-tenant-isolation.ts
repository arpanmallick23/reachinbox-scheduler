import '../src/config/env.js';
import express from 'express';
import cors from 'cors';
import http from 'http';
import { RedisMemoryServer } from 'redis-memory-server';
import { Redis } from 'ioredis';
import { prisma } from '../src/db/prisma.js';
import { generateJwtToken } from '../src/utils/jwt.js';
import { emailRouter } from '../src/routes/email.routes.js';
import { authRouter } from '../src/routes/auth.routes.js';

async function makeRequest(
  server: http.Server,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: any
): Promise<{ status: number; body: any }> {
  const address = server.address() as any;
  const port = address.port;

  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : undefined;
    const reqHeaders = {
      ...headers,
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
    };

    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: reqHeaders,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          let parsed = data;
          try {
            parsed = JSON.parse(data);
          } catch {}
          resolve({ status: res.statusCode || 500, body: parsed });
        });
      }
    );

    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runTenantIsolationTests() {
  console.log('=== TEST 6: API TENANT ISOLATION & ACCESS CONTROL AUDIT ===');
  let redisServer: RedisMemoryServer | null = null;
  let redisClient: Redis | null = null;

  redisServer = new RedisMemoryServer();
  const host = await redisServer.getHost();
  const port = await redisServer.getPort();
  redisClient = new Redis({ host, port, maxRetriesPerRequest: null });

  const app = express();
  app.use(cors());
  app.use(express.json());
  app.use('/api', authRouter);
  app.use('/api', emailRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));

  try {
    // 1. Setup two distinct tenants in PostgreSQL
    const userA = await prisma.user.upsert({
      where: { email: 'tenant_a@reachinbox.local' },
      update: {},
      create: { email: 'tenant_a@reachinbox.local', name: 'Tenant A', googleId: 'google-tenant-a' },
    });

    const userB = await prisma.user.upsert({
      where: { email: 'tenant_b@reachinbox.local' },
      update: {},
      create: { email: 'tenant_b@reachinbox.local', name: 'Tenant B', googleId: 'google-tenant-b' },
    });

    const senderA = await prisma.emailSender.upsert({
      where: { userId_email: { userId: userA.id, email: 'sender_a@reachinbox.local' } },
      update: {},
      create: { userId: userA.id, email: 'sender_a@reachinbox.local', name: 'Sender A' },
    });

    const senderB = await prisma.emailSender.upsert({
      where: { userId_email: { userId: userB.id, email: 'sender_b@reachinbox.local' } },
      update: {},
      create: { userId: userB.id, email: 'sender_b@reachinbox.local', name: 'Sender B' },
    });

    const scheduleA = await prisma.emailSchedule.create({
      data: {
        userId: userA.id,
        senderId: senderA.id,
        subject: "Tenant A's Confidential Schedule",
        body: 'Top secret',
        scheduledAt: new Date(Date.now() + 100000),
        status: 'SCHEDULED',
        recipients: { create: [{ email: 'partner@tenanta.com' }] },
      },
    });

    const tokenA = generateJwtToken({ userId: userA.id, email: userA.email, role: 'USER' });
    const tokenB = generateJwtToken({ userId: userB.id, email: userB.email, role: 'USER' });

    console.log('[1] Created Tenant A, Tenant B, Senders, and Schedules.');

    // Test 1: Unauthenticated request to /api/emails/scheduled
    console.log('[2] Testing unauthenticated request (expect 401)...');
    const unauthRes = await makeRequest(server, 'GET', '/api/emails/scheduled');
    console.log(`Unauthenticated GET /api/emails/scheduled -> ${unauthRes.status}`);
    if (unauthRes.status !== 401) {
      throw new Error(`Expected 401 Unauthorized, got ${unauthRes.status}`);
    }

    // Test 2: Tenant B attempts to fetch Tenant A's scheduled emails list
    console.log("[3] Testing list isolation: Tenant B should not see Tenant A's schedules...");
    const listBRes = await makeRequest(server, 'GET', '/api/emails/scheduled', {
      Authorization: `Bearer ${tokenB}`,
    });
    console.log(`Tenant B GET /api/emails/scheduled -> ${listBRes.status}`);
    if (listBRes.status !== 200) {
      throw new Error(`Expected 200, got ${listBRes.status}`);
    }
    const tenantBSchedules = listBRes.body.data;
    const leakFound = tenantBSchedules.some((s: any) => s.id === scheduleA.id || s.userId === userA.id);
    console.log(`Did Tenant B receive Tenant A's schedule? ${leakFound ? 'YES (LEAK)' : 'NO (SECURE)'}`);
    if (leakFound) {
      throw new Error("Security breach: Tenant B can see Tenant A's schedules in list!");
    }

    // Test 3: Tenant B attempts to cancel Tenant A's schedule
    console.log("[4] Testing modification isolation: Tenant B attempts to DELETE Tenant A's schedule...");
    const cancelRes = await makeRequest(server, 'DELETE', `/api/emails/schedules/${scheduleA.id}`, {
      Authorization: `Bearer ${tokenB}`,
    });
    console.log(`Tenant B DELETE /api/emails/schedules/${scheduleA.id} -> ${cancelRes.status}`);
    if (cancelRes.status !== 404 && cancelRes.status !== 403) {
      throw new Error(`Expected 404 or 403, got ${cancelRes.status}`);
    }

    // Confirm schedule A was NOT cancelled in DB
    const verifyScheduleA = await prisma.emailSchedule.findUniqueOrThrow({
      where: { id: scheduleA.id },
    });
    console.log(`Tenant A schedule status after malicious cancel attempt: ${verifyScheduleA.status}`);
    if (verifyScheduleA.status === 'FAILED') {
      throw new Error("Tenant B was able to modify Tenant A's schedule!");
    }

    // Test 4: Tenant B attempts to forge schedule using Tenant A's sender
    console.log("[5] Testing creation forging: Tenant B attempts to schedule using Tenant A's senderId...");
    const forgeRes = await makeRequest(
      server,
      'POST',
      '/api/emails/schedule',
      { Authorization: `Bearer ${tokenB}` },
      {
        senderId: senderA.id,
        recipientEmails: ['victim@example.com'],
        subject: 'Forged Send Attempt',
        body: 'Forged body',
        scheduledAt: new Date(Date.now() + 60000).toISOString(),
      }
    );
    console.log(`Tenant B POST with Tenant A's senderId -> ${forgeRes.status}`);
    if (forgeRes.status !== 400 && forgeRes.status !== 403 && forgeRes.status !== 404) {
      throw new Error(`Expected error (400/403/404), got ${forgeRes.status}`);
    }

    console.log('✅ TEST 6 (API TENANT ISOLATION) PASSED CLEANLY');
  } finally {
    server.close();
    if (redisClient) await redisClient.quit();
    if (redisServer) await redisServer.stop();
    await prisma.$disconnect();
  }
}

runTenantIsolationTests().catch(async (err) => {
  console.error('Tenant isolation test failed:', err);
  await prisma.$disconnect();
  process.exit(1);
});
