import { Router } from 'express';
import basicAuth from 'express-basic-auth';
import { createBullBoard } from '@bull-board/api';
// @ts-ignore: BullMQAdapter import resolution in ESM
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { ExpressAdapter } from '@bull-board/express';
import { emailQueue } from '../queue/email.queue.js';

export function setupBullBoard(): Router {
  const serverAdapter = new ExpressAdapter();
  serverAdapter.setBasePath('/admin/queues');

  createBullBoard({
    queues: [new BullMQAdapter(emailQueue) as any],
    serverAdapter,
  });

  const bullBoardRouter = Router();

  const user = process.env.BULL_BOARD_USER || 'admin';
  const pass = process.env.BULL_BOARD_PASS || 'adminpassword';

  // Protect Bull Board with HTTP Basic Authentication
  bullBoardRouter.use(
    '/admin/queues',
    basicAuth({
      users: { [user]: pass },
      challenge: true,
      realm: 'ReachInbox Queue Monitor',
    }),
    serverAdapter.getRouter()
  );

  return bullBoardRouter;
}
