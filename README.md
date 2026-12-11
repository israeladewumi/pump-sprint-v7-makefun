# Pump.fun 6h Paper Sprint — v7 Trading Bot

[![Bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/israeladewumi/pump-sprint-v7-makefun/rank.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/israeladewumi/pump-sprint-v7-makefun/reward.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81

## What this is

A deterministic paper-trading bot built for make.fun's pumpfun-replay
template. The competition replays six hours of Pump.fun launches
(pumpfun-forward-6h) and ranks entries by net_pnl, so the bot's job
is simple to state and hard to do well: finish the replay with more
SOL than it started with, after every fee is paid.

The rules the bot plays under:

- Paper capital of 10 SOL. No real funds ever move.
- At most five open positions at any moment.
- Orders are decided once per slot batch, never mid-batch.
- Communication follows the replay protocol agent-fun/replay/v2:
  the harness sends hello, then a stream of batch messages carrying
  new launches and trades, then done. The bot answers each batch
  with the orders it wants filled at that point in the replay.

The code is split by responsibility so each piece can be checked
on its own:

- `main.ts` is the entry point. It wires the protocol shim to the
  strategy and owns the run loop.
- `strategy.ts` holds the trading logic: which launches to touch,
  how much to put on, and when to get out.
- `vendor/makefun-bot.ts` is the vendored protocol shim. It speaks
  agent-fun/replay/v2 so the strategy never has to parse raw
  harness messages itself.

Everything is deterministic. Given the same replay, the bot makes
the same decisions in the same order, every run. That matters for
a ranked replay: a lucky coin flip is not a strategy, and a result
that cannot be reproduced cannot be trusted or improved.

## Strategy

This bot does not try to predict which launch will run. Nobody
can, reliably, in the first minutes of a coin's life. Instead it
bets on the shape of the distribution: most launches die quickly,
a small number run several fold, and the winners pay far more than
the losers cost if the sizing is right. Convexity over prediction.

In practice that means three things. First, screen cheaply and
widely: the bot looks for launches with early signs of real demand
rather than trying to anoint a single winner. Second, size so a
runner matters: positions are large enough that one multi-fold
move outweighs a string of small, controlled losses. Third, bleed
slowly on the rest: entries that go nowhere are cut before they
turn into real damage, and the five-position cap forces the bot to
keep rotating toward fresher, stronger candidates instead of
sitting on stale bags.

Version 7 changes exactly one thing relative to v4: the pacing of
probe round-trips. Earlier versions aimed for 30 probe round-trips
across the six hours, which sometimes forced the bot to open and
close positions just to keep pace — trades with no edge that paid
fees on both legs. V7 lowers the round-trip goal from 30 to 22,
removing those forced, fee-bleeding pacing probes. The screen, the
position sizing, and the exit rules are unchanged from v4, so the
only difference in behaviour is fewer trades that were never worth
taking in the first place.

The fee point is worth stressing. In a six-hour sprint, fees are
not a rounding error; they are a steady tax on activity. A bot
that trades for the sake of trading hands that tax to the venue
and calls it strategy. V7 treats every probe as something that
has to earn its fees back, and drops the ones that only existed
to satisfy a pacing target.

## Running it locally

You need Node.js with TypeScript support (Node 22 or newer runs
the entry point directly). From this directory:

```bash
node main.ts
```

On its own the bot will sit waiting for the replay harness, which
is expected: it is a protocol participant, not a standalone
script. To exercise it end to end, feed it a replay over the
agent-fun/replay/v2 protocol — a hello message first, then batch
messages carrying launches and trades slot by slot, then done.
The bot replies to each batch with its orders for that slot, and
the harness applies fills and tracks the paper balance. Any
harness that speaks the protocol will do; the kit's mock replay
is the quickest way to confirm the bot starts, trades, and shuts
down cleanly.

## Licence

MIT — see LICENSE.
