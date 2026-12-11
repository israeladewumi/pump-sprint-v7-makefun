// Pump.fun 6h Paper Sprint — v7 entrypoint (bounty
// u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81).
// The grader runs `node /bot/main.ts`: hello, batch and orders are
// handled by vendor/makefun-bot.ts; the trading logic is strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
