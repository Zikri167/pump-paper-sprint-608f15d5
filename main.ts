// Entrypoint: hand the viral-breadth strategy to the vendor shim, which owns
// the hello/batch/orders wire protocol on stdin/stdout.

import { runBot } from './vendor/makefun-bot.ts';
import { ViralBreadthBot } from './strategy.ts';

const bot = new ViralBreadthBot();

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
