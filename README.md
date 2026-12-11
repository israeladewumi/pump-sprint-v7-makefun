# Pump.fun 6h Paper Sprint — v7 Trading Bot

[![Bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/israeladewumi/pump-sprint-v7-makefun/rank.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/israeladewumi/pump-sprint-v7-makefun/reward.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

## What

A deterministic paper-trading bot for make.fun's `pumpfun-replay`
template (`pumpfun-forward-6h`, ranked by `net_pnl`): 10 SOL paper
capital, five open positions at most, orders decided per slot batch
on the replay protocol `agent-fun/replay/v2`. Entry point
`main.ts`; strategy in `strategy.ts`; protocol shim vendored at
`vendor/makefun-bot.ts`.

## Strategy

Convexity over prediction. Most launches die; a few run several
fold, and a six-hour window is decided by capturing one of them
with size while bleeding almost nothing elsewhere.

- **Selective launch screen.** Only young curves (age ≤ 45 slots)
  with real reserves 0.8–9 SOL, several distinct outside buyers,
  at least five holders, a bounded create-slot bundle, no outsized
  sell yet, a creator buy of 0.2–3.5 SOL, a meaningful first
  outside buy, rising ten-slot price and flow, and a buy as the
  newest print. Every relaxation of this screen was measured
  walk-forward and lost money: its exclusions pay.
- **Confirmation scaling.** A small first tranche (capped by the
  harness at 1% of real reserves per batch) builds toward a
  2.5 SOL stake only while liquidation gain and inflow confirm;
  trades up 30% may build to 4.5 SOL. Unconfirmed trades are cut
  at a 12% stop and never scaled.
- **Banking ladder.** At +50% liquidation gain the whole position
  is banked (the retained tail round-tripped to breakeven more
  often than it extended). A 9% trailing stop arms at +10%,
  fading-flow and creator-dump exits guard the rest, and a
  400-slot time stop (900 for gainers) recycles slots.
- **End-of-window guard.** No new entries or adds in the last
  ~35 minutes of the six-hour window and flat trades close in the
  last ~15: late entries cannot mature and only bleed into the
  flatten. (This deliberately sacrifices the 24-hour dev-window
  score; the final window is six hours.)
- **Guards.** An equity guard halves size below 8.2 SOL and halts
  entries below 7.2 SOL; a market-heat gate stands entries down
  when recent launches almost never ran; pacing probes keep the
  20-coin round-trip bar on schedule. Sell orders carry 500 bps
  slippage tolerance so exits are not dumped through a stale hole.

Determinism: only the batch stream is read — no clock, no
environment, no unseeded randomness. Maps iterate in insertion
order, flow sums accumulate newest print first, and candidates
sort by (score desc, mint asc), so two executions produce
byte-identical action logs.

## Validation

Walk-forward on the kit dev dataset (four consecutive 6h windows,
mean over four failed-tx keys): **+0.581 SOL mean 6h PnL, 4/4
windows positive** (hold-cash 0.000; equal-weight −0.049), max
drawdown ≤ 2.3% per window, 30+ round-trip coins per window.
Alternate failed-tx keys and 3h-shifted windows agree. Full
numbers, baselines and the weakest window are in `grade.md`.

## Run

```bash
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

Local grading with the kit:

```bash
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## Licence

MIT — see `LICENSE`.
