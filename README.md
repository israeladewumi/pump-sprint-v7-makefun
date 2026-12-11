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

Everything is deterministic: same replay in, same decisions out,
every run. In a ranked replay a result that cannot be reproduced
cannot be trusted, let alone improved.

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

Fees deserve the emphasis: in a six-hour sprint they are a
steady tax on activity, not a rounding error. V7 makes every
probe earn its fees back, and drops the ones that only existed
to satisfy a pacing target.

## Validation

V7 was accepted only because it beat v4 everywhere it was
measured, not just on the window it was tuned against. The
evidence, all in SOL per six-hour replay unless stated otherwise:

- Multi-window walk-forward: mean +0.587 for v7 against +0.581
  for v4, and every individual window improved. A change that
  wins on average but loses on half the windows is usually noise;
  this one moved all of them the same way.
- Held-out pooled: +2.307 against +2.271. These are windows the
  pacing change was not tuned on, so the gain is not just the
  tuner memorising its own homework.
- Fresh held-out: +0.268 against +0.262, on data held back until
  the final comparison.
- Kit mock replay: netPnl of 14,211,234 lamports from 62 fills
  across 23 round-trips, byte-identical across repeated runs,
  which confirms the determinism the strategy section promises.

The margins are small, and that is expected: v7 removes a handful
of fee-bleeding probes rather than reinventing the strategy. The
claim is narrow — same screen, same sizing, same exits, fewer
worthless trades — and the numbers above are exactly the shape
that claim predicts.

## Running it locally

You need Node.js with TypeScript support (Node 22 or newer runs
the entry point directly). From this directory:

```bash
node main.ts
```

On its own the bot waits for the replay harness — it is a
protocol participant, not a standalone script. Feed it a replay
over agent-fun/replay/v2: hello first, then batch messages with
launches and trades slot by slot, then done. The bot answers
each batch with its orders; the harness applies fills and tracks
the paper balance. The kit's mock replay is the quickest check
that it starts, trades, and shuts down cleanly.

## Licence

MIT — see LICENSE.
