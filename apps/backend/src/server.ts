import express from 'express';
import cors from 'cors';
import { config } from './config/env.js';
import { healthRouter } from './routes/health.js';
import { authRouter } from './routes/auth.routes.js';
import { slackRouter } from './routes/slack.routes.js';
import { emailSearchRouter } from './routes/email-search.routes.js';
import { emailRouter } from './routes/email.routes.js';
import { setupBullBoard } from './routes/bull-board.routes.js';
import { outboxDispatcher } from './services/outbox-dispatcher.service.js';
import { staleRecoveryService } from './services/stale-recovery.service.js';
import { createEmailWorker } from './workers/email.worker.js';
import { elasticsearchService } from './services/elasticsearch.service.js';

const app = express();

app.use(cors({ origin: config.frontendUrl, credentials: true }));
app.use(express.json());

app.use(setupBullBoard());

app.use('/api', healthRouter);
app.use('/api', authRouter);
app.use('/api', emailRouter);
app.use('/api', slackRouter);
app.use('/api', emailSearchRouter);

let server: any = null;
if (process.env.NODE_ENV !== 'test' && !process.env.VITEST && !process.env.TEST_MODE) {
  server = app.listen(config.port, '0.0.0.0', async () => {
    console.log(`Backend server running on port ${config.port} (0.0.0.0) in ${config.nodeEnv} mode`);
    
    await elasticsearchService.initIndex();
    elasticsearchService.startRecoveryWorker();

    outboxDispatcher.start();
    staleRecoveryService.start();
    const worker = createEmailWorker();

    const gracefulShutdown = async (signal: string) => {
      console.log(`Received ${signal}, shutting down gracefully...`);
      outboxDispatcher.stop();
      staleRecoveryService.stop();
      elasticsearchService.stopRecoveryWorker();
      await worker.close();
      server.close(() => {
        console.log('HTTP server closed');
        process.exit(0);
      });
    };

    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  });
}

export default app;
