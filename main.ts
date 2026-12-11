// Pump.fun 6h Paper Sprint entrypoint (bounty
// u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81).
// The grader runs `node /bot/main.ts` under agent-fun/replay/v2:
// vendor/makefun-bot.ts owns the wire protocol, strategy.ts owns the
// trading decisions.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
