import { Mochi, logger } from 'mochi-framework';
import { routes, queues } from './routes';

await Mochi.serve({
  port: 3333,
  routes,
  queue: { queues },
});

logger.info('Server running at http://localhost:3333');
