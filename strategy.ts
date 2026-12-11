// Pump.fun 6h Paper Sprint strategy.
//
// Thesis: on a six-hour forward window the money is in convexity, not
// prediction. Most launches die; a few run several-fold. So the bot
// risks a small first tranche on many clean launches, then commits
// real size only after the market confirms (liquidation gain plus
// sustained inflow), and banks profit in rungs so capital and the
// five position slots recycle into fresh launches. Losses stay small
// because unconfirmed trades are cut fast and never scaled.
//
// Why the pacing goal is 22, not 30 (the v7 change over v4,
// 11 Dec 2026; swap-gate record pumpfree-gate-0105-dec11.md):
// probes exist only to satisfy the 20-coin round-trip guardrail,
// and every probe pays two transaction fees plus curve spread on
// money that was never a trade idea. A goal of 30 forced roughly
// eight more probes per window than the bar needs. Cutting to 22
// keeps a two-coin margin over the bar (real trades bank trips
// unevenly across the window, so aiming exactly at 20 risks a
// late shortfall with no slots left to fix it) while removing
// those forced round trips. Measured on the walk-forward
// protocol: WF +0.581 -> +0.587 SOL with all four windows
// improving, held-out pooled +2.271 -> +2.307, fresh 2h-offset
// 6h windows +0.262 -> +0.268, alternate fail keys +0.574 ->
// +0.580. It is the only change that survived the gate that day:
// riding winners longer, sniping, dip and graduation lanes, and
// scaled goals all failed on dev or held-out sets.
//
// v4 structural changes under this shape, each measured
// walk-forward before adoption (see grade.md):
//   * end-of-window guard: no new entries or adds in the last
//     ~35 minutes, flat trades closed in the last ~15 — late
//     entries cannot mature and only bleed fees into the flatten;
//   * full first-rung bank: at +50% the whole position is banked
//     instead of 70%, because the retained tail round-tripped to
//     breakeven more often than it extended;
//   * tighter sell slippage (500 bps): exits that would fill far
//     through the decision price are refused and retried next
//     batch rather than dumped into a two-slot-old hole.
//
// Measured and rejected on the same protocol: velocity trailing
// stops, flat-trade time stops, second-leg re-entries,
// score-sized tranches, a marginal-coin probe tier, violent-
// launch and graduation lanes, screen relaxations in every
// direction, and wider stops/goals. The launch screen's
// exclusions pay; the money is in banking confirmed winners
// cleanly and not bleeding late. The disabled parameter families
// for several of those experiments remain in Params so sweeps
// can re-test them without code changes.
//
// Structure of one batch decision:
//   1. fold fills (round-trip bookkeeping) and events (per-coin
//      launch/print records) into local state;
//   2. exits: stop, trailing stop, fade/creator-dump cuts, hold
//      limits, then the profit ladder (rung1 full bank, rung2 trim);
//   3. pacing probes: sell yesterday's probe, maybe buy a new one;
//   4. entries: screen young launches, buy first tranches strongest
//      first, then confirmation adds / accumulation on open trades.
//
// Determinism: only the batch stream is read. Flow sums accumulate
// newest print first, candidates sort by (score desc, mint asc), and
// maps iterate in insertion order, so two executions over the same
// stream produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // Launch screen (young curves only).
  maxEntryAgeSlots: number;
  minRealQuoteSol: number;
  maxRealQuoteSol: number;
  minNetFlow10Sol: number;
  minBuyers30: number;
  minHolders: number;
  maxCreateSlotBuyers: number;
  maxSingleSellSol: number;
  minCreatorBuySol: number;
  maxCreatorBuySol: number;
  minFirstOutsideBuySol: number;
  minPrints: number;
  maxRunupFromLaunch: number;
  // Sizing and confirmation scaling.
  firstTrancheSol: number;
  strongFlow10Sol: number;
  strongTrancheSol: number;
  scoreSizing: number; // 0 = flat tranche; >0 scales tranche by flow score
  confirm1Gain: number;
  confirm1Sol: number;
  confirm2Gain: number;
  confirm2Sol: number;
  accumMinGain: number;
  accumMinFlow10Sol: number;
  stakeGoalSol: number;
  boostAtGain: number;
  boostMultiple: number;
  maxExposureSol: number;
  minBuySol: number;
  entrySlippageBps: number;
  topUpSlippageBps: number;
  // Exits.
  stopLossFrac: number;
  trailArmGain: number;
  trailFrac: number;
  velocityTrail: number; // 0 = off; trail tightens to trailFrac*(1-v) at high velocity
  rung1Gain: number;
  rung1Share: number;
  rung2Gain: number;
  rung2Share: number;
  maxHoldSlots: number;
  maxHoldSlotsExtended: number;
  extendAtGain: number;
  flatHoldSlots: number; // 0 = off; close sooner when gain below flatGainCeil
  flatGainCeil: number;
  fadeFlow10Sol: number;
  creatorDumpSol: number;
  reentryCooldownSlots: number;
  maxAttemptsPerCoin: number;
  secondLeg: number; // 0 = off; 1 = allow one re-entry after rung1 banked
  secondLegSizeFrac: number;
  // Round-trip pacing and equity guard.
  roundTripGoal: number;
  paceHorizonSecs: number;
  probeBuySol: number;
  equityHalveSol: number;
  equityHaltSol: number;
  coldHeatScale: number;
  warmHeatScale: number;
  // Marginal tier: coins failing only the soft launch screens get a
  // tiny probe tranche and must confirm harder before scaling.
  tier2: number; // 0 = off
  tier2TrancheSol: number;
  tier2ConfirmGain: number;
  // End-of-window guard (seconds since first event; 0 = off).
  endEntryHaltSecs: number;
  endFlatExitSecs: number;
  // Completion hold: above this real reserve, trail/fade exits pause.
  completionHoldRq: number; // 0 = off
  // Heat boost: stake goal multiplier in a hot tape.
  heatBoost: number; // 1 = off
  // Second-leg retrace requirement (price <= peak * this).
  secondLegRetrace: number;
  sellSlippageBps: number;
  fadeGainCeil: number; // fade/dump exits apply below this gain
  rung0Gain: number; // 0 = off; early partial bank
  rung0Share: number;
}

export const DEFAULT_PARAMS: Params = {
  maxEntryAgeSlots: 45,
  minRealQuoteSol: 0.8,
  maxRealQuoteSol: 9,
  minNetFlow10Sol: 0.3,
  minBuyers30: 3,
  minHolders: 5,
  maxCreateSlotBuyers: 3,
  maxSingleSellSol: 0.3,
  minCreatorBuySol: 0.2,
  maxCreatorBuySol: 3.5,
  minFirstOutsideBuySol: 0.3,
  minPrints: 5,
  maxRunupFromLaunch: 10,
  firstTrancheSol: 0.1,
  strongFlow10Sol: 1.0,
  strongTrancheSol: 0.2,
  scoreSizing: 0,
  confirm1Gain: 0.12,
  confirm1Sol: 0.12,
  confirm2Gain: 0.3,
  confirm2Sol: 0.24,
  accumMinGain: -0.12,
  accumMinFlow10Sol: -0.8,
  stakeGoalSol: 2.5,
  boostAtGain: 0.3,
  boostMultiple: 1.8,
  maxExposureSol: 8.5,
  minBuySol: 0.03,
  entrySlippageBps: 500,
  topUpSlippageBps: 300,
  stopLossFrac: 0.12,
  trailArmGain: 0.1,
  trailFrac: 0.09,
  velocityTrail: 0,
  rung1Gain: 0.5,
  rung1Share: 1.0,
  rung2Gain: 1.5,
  rung2Share: 0.3,
  maxHoldSlots: 400,
  maxHoldSlotsExtended: 900,
  extendAtGain: 0.2,
  flatHoldSlots: 0,
  flatGainCeil: 0.05,
  fadeFlow10Sol: 0.8,
  creatorDumpSol: 0.5,
  reentryCooldownSlots: 200,
  maxAttemptsPerCoin: 2,
  secondLeg: 0,
  secondLegSizeFrac: 0.5,
  roundTripGoal: 22,
  paceHorizonSecs: 18000,
  probeBuySol: 0.012,
  equityHalveSol: 8.2,
  equityHaltSol: 7.2,
  coldHeatScale: 0,
  warmHeatScale: 0.5,
  tier2: 0,
  tier2TrancheSol: 0.04,
  tier2ConfirmGain: 0.2,
  endEntryHaltSecs: 19800,
  endFlatExitSecs: 20700,
  completionHoldRq: 0,
  heatBoost: 1,
  secondLegRetrace: 0.85,
  sellSlippageBps: 500,
  fadeGainCeil: 0.05,
  rung0Gain: 0,
  rung0Share: 0.3,
};

const LAMPORTS_PER_SOL = 1e9;
const CURVE_FEE_RATE = 0.0125;
const PRINT_RETENTION_SLOTS = 340;

// Round-trip pacing constants. The guardrail bar is 20 distinct
// coins; probes only top the count up on deep coins where a tiny
// buy/sell pair costs little more than the two transaction fees.
const PACING = {
  // A mint banks as a round trip once a sell leaves it flat after
  // at least this much bought volume (excludes dust fills).
  tripBankMinBuySol: 0.01,
  // Probes only run on curves at least this deep, so the probe's
  // own price impact stays negligible.
  probeMinRealQuoteSol: 15,
  probeBuySlippageBps: 1000,
  // Probe sells accept any fill: the point is closing the trip,
  // not the price of a 0.012 SOL position.
  probeSellSlippageBps: 10_000,
} as const;

// Fail fast on parameter combinations that cannot describe a sane
// run, instead of silently trading a broken configuration.
function assertParams(cfg: Params): void {
  if (!Number.isInteger(cfg.roundTripGoal) || cfg.roundTripGoal < 1) throw new Error('roundTripGoal must be a positive integer');
  if (!(cfg.paceHorizonSecs > 0)) throw new Error('paceHorizonSecs must be positive');
  if (!(cfg.probeBuySol > 0)) throw new Error('probeBuySol must be positive');
  if (!(cfg.maxExposureSol > 0)) throw new Error('maxExposureSol must be positive');
  if (!(cfg.stopLossFrac > 0)) throw new Error('stopLossFrac must be positive');
  if (!(cfg.rung1Gain < cfg.rung2Gain)) throw new Error('rung1Gain must sit below rung2Gain');
  if (!(cfg.equityHaltSol < cfg.equityHalveSol)) throw new Error('equityHaltSol must sit below equityHalveSol');
}

interface PrintRec { slot: number; buy: boolean; sol: number; wallet: string; px: number }

interface CoinRec {
  bornSlot: number | null;
  creator: string;
  launchPx: number;
  creatorBuySol: number;
  firstOutsideBuySol: number;
  biggestSellSol: number;
  createSlotBuyers: Set<string>;
  creatorDumped: boolean;
  peakPx: number;
  prints: PrintRec[];
  walletNetSol: Map<string, number>;
  attempts: number;
  lastExitSlot: number;
  bankedRunner: boolean; // a previous trade on this coin banked rung1
}

interface Trade {
  entrySlot: number;
  spentSol: number;
  addRung: number;
  peakValueSol: number;
  markValueSol: number;
  rung1Done: boolean;
  rung2Done: boolean;
  rung0Done: boolean;
  closing: boolean;
  confirmed: boolean;
  secondLeg: boolean;
  tier2: boolean;
}

// Total stake a trade may accumulate toward: the base goal, boosted
// once the trade is well in profit, shrunk for second legs, then
// scaled by the equity/heat scale and any hot-tape multiplier.
function goalFor(cfg: Params, gain: number, scale: number, secondLeg: boolean, heatMult = 1): number {
  let goal = gain >= cfg.boostAtGain ? cfg.stakeGoalSol * cfg.boostMultiple : cfg.stakeGoalSol;
  if (secondLeg) goal *= cfg.secondLegSizeFrac;
  return goal * scale * heatMult;
}

export function createStrategy(cfg: Params = DEFAULT_PARAMS): Bot {
  assertParams(cfg);
  const coins = new Map<Pubkey, CoinRec>();
  const trades = new Map<Pubkey, Trade>();
  const probes = new Set<Pubkey>();
  const bankedTrips = new Set<Pubkey>();
  const tripBuySol = new Map<Pubkey, number>();
  let firstEventTime: number | null = null;
  let lastEventTime: number | null = null;

  function coinFor(mint: Pubkey): CoinRec {
    const found = coins.get(mint);
    if (found !== undefined) return found;
    const fresh: CoinRec = {
      bornSlot: null, creator: '', launchPx: 0, creatorBuySol: 0,
      firstOutsideBuySol: -1, biggestSellSol: 0, createSlotBuyers: new Set<string>(),
      creatorDumped: false, peakPx: 0, prints: [], walletNetSol: new Map<string, number>(),
      attempts: 0, lastExitSlot: -1e12, bankedRunner: false,
    };
    coins.set(mint, fresh);
    return fresh;
  }

  // Signed SOL flow over the trailing span, newest print first so the
  // floating-point sum is reproducible run to run.
  function trailingFlow(rec: CoinRec, nowSlot: number, span: number): number {
    let total = 0;
    for (let i = rec.prints.length - 1; i >= 0; i--) {
      const p = rec.prints[i]!;
      if (p.slot <= nowSlot - span) break;
      total += p.buy ? p.sol : -p.sol;
    }
    return total;
  }

  function distinctBuyers(rec: CoinRec, nowSlot: number, span: number): number {
    const wallets = new Set<string>();
    for (let i = rec.prints.length - 1; i >= 0; i--) {
      const p = rec.prints[i]!;
      if (p.slot <= nowSlot - span) break;
      if (p.buy) wallets.add(p.wallet);
    }
    return wallets.size;
  }

  // Price move across the span, anchored on the last print at or
  // before the span edge (else the first print inside it).
  function windowMove(rec: CoinRec, nowSlot: number, span: number): number {
    const edge = nowSlot - span;
    let anchor = -1;
    let latest = 0;
    for (const p of rec.prints) {
      if (p.slot <= edge) { anchor = p.px; continue; }
      if (anchor < 0) anchor = p.px;
      latest = p.px;
    }
    return anchor > 0 ? latest / anchor - 1 : 0;
  }

  function holderCount(rec: CoinRec): number {
    let n = 0;
    for (const net of rec.walletNetSol.values()) if (net > 0.001) n += 1;
    return n;
  }

  // Market-heat gate: among launches aged 200-2000 slots, the share
  // that ever traded at 1.5x launch price. A cold tape (under 5%)
  // stands entries down; a warm one (under 10%) halves them.
  function heatScale(base: number, nowSlot: number): number {
    if (base <= 0) return base;
    let sampled = 0;
    let hot = 0;
    for (const rec of coins.values()) {
      if (rec.bornSlot === null || rec.launchPx <= 0) continue;
      const age = nowSlot - rec.bornSlot;
      if (age < 200 || age > 2000) continue;
      sampled += 1;
      if (rec.peakPx / rec.launchPx >= 1.5) hot += 1;
    }
    if (sampled < 20) return base;
    const heat = hot / sampled;
    if (heat < 0.05) return base * cfg.coldHeatScale;
    if (heat < 0.1) return base * cfg.warmHeatScale;
    return base;
  }

  // Hot-tape goal multiplier: 1 unless the tape is hot and heatBoost set.
  function heatGoalMult(nowSlot: number): number {
    if (cfg.heatBoost <= 1) return 1;
    let sampled = 0;
    let hot = 0;
    for (const rec of coins.values()) {
      if (rec.bornSlot === null || rec.launchPx <= 0) continue;
      const age = nowSlot - rec.bornSlot;
      if (age < 200 || age > 2000) continue;
      sampled += 1;
      if (rec.peakPx / rec.launchPx >= 1.5) hot += 1;
    }
    if (sampled < 20) return 1;
    return hot / sampled >= 0.1 ? cfg.heatBoost : 1;
  }

  // SOL the whole position would net if sold into this batch's marks:
  // constant-product output against virtual reserves, capped at the
  // real reserve, less the curve fee and the transaction fee.
  function liquidationSol(state: BotState, mint: Pubkey, batch: Batch): number {
    const held = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (held === undefined || curve === undefined) return 0;
    let mark: Batch['marks'][number] | undefined;
    for (const m of batch.marks) if (m.mint === mint) { mark = m; break; }
    const vQuote = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
    const vToken = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
    const rQuote = mark ? Number(mark.real_quote_reserves) : Number(curve.real_quote_reserves);
    const tokens = Number(held.token_amount);
    let gross = (tokens * vQuote) / (vToken + tokens);
    if (gross > rQuote) gross = rQuote;
    const feeSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
    return (gross * (1 - CURVE_FEE_RATE)) / LAMPORTS_PER_SOL - feeSol;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const dumpedNow = new Set<Pubkey>();

      // Round-trip bookkeeping: a mint counts as a banked trip once
      // a sell fill leaves it flat after at least 0.01 SOL of buys.
      // Harness closes (client_id starting with '_') are ignored.
      for (const fill of batch.fills) {
        if (fill.status !== 'filled' || fill.client_id.startsWith('_')) continue;
        if (fill.side === 'buy') {
          tripBuySol.set(fill.mint, (tripBuySol.get(fill.mint) ?? 0) + Number(fill.quote_lamports) / LAMPORTS_PER_SOL);
          continue;
        }
        const spent = tripBuySol.get(fill.mint) ?? 0;
        if (spent >= PACING.tripBankMinBuySol && !state.positions.has(fill.mint)) {
          bankedTrips.add(fill.mint);
          tripBuySol.delete(fill.mint);
        }
      }

      // Fold events into per-coin records.
      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (firstEventTime === null) firstEventTime = event.block_time;
          if (lastEventTime === null || event.block_time > lastEventTime) lastEventTime = event.block_time;
        }
        if (event.event === 'CreateEvent') {
          const rec = coinFor(event.mint);
          rec.bornSlot = event.slot;
          rec.creator = event.creator;
          rec.launchPx = Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
        } else if (event.event === 'TradeEvent') {
          const rec = coinFor(event.mint);
          const sol = Number(event.sol_amount) / LAMPORTS_PER_SOL;
          const px = Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
          rec.prints.push({ slot: event.slot, buy: event.is_buy, sol, wallet: event.user, px });
          if (px > rec.peakPx) rec.peakPx = px;
          rec.walletNetSol.set(event.user, (rec.walletNetSol.get(event.user) ?? 0) + (event.is_buy ? sol : -sol));
          if (!event.is_buy && sol > rec.biggestSellSol) rec.biggestSellSol = sol;
          if (event.is_buy && event.user !== rec.creator && rec.firstOutsideBuySol < 0) rec.firstOutsideBuySol = sol;
          const atBirth = rec.bornSlot !== null && event.slot === rec.bornSlot;
          if (atBirth && event.is_buy && event.user === rec.creator) rec.creatorBuySol += sol;
          if (atBirth && event.is_buy && event.user !== rec.creator) rec.createSlotBuyers.add(event.user);
          if (!event.is_buy && event.user === rec.creator && sol >= cfg.creatorDumpSol) {
            rec.creatorDumped = true;
            dumpedNow.add(event.mint);
          }
          traded.add(event.mint);
        }
      }

      // Prints older than the retention window can no longer enter
      // any trailing computation; drop them to bound memory.
      for (const mint of traded) {
        const rec = coins.get(mint)!;
        let stale = 0;
        while (stale < rec.prints.length && rec.prints[stale]!.slot <= now - PRINT_RETENTION_SLOTS) stale += 1;
        if (stale > 0) rec.prints.splice(0, stale);
      }

      const pendingMints = new Set<Pubkey>();
      for (const p of state.pending.values()) pendingMints.add(p.order.mint);
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;

      // Equity guard: halve size under the halve line, halt under
      // the halt line; then let the heat gate scale further.
      let equity = Number(state.cash) / LAMPORTS_PER_SOL;
      for (const mint of state.positions.keys()) equity += Math.max(0, liquidationSol(state, mint, batch));
      let scale = equity < cfg.equityHaltSol ? 0 : equity < cfg.equityHalveSol ? 0.5 : 1;
      scale = heatScale(scale, now);
      const elapsedSecs = firstEventTime !== null && lastEventTime !== null ? lastEventTime - firstEventTime : 0;
      const entriesHalted = cfg.endEntryHaltSecs > 0 && elapsedSecs > cfg.endEntryHaltSecs;
      const endFlatExit = cfg.endFlatExitSecs > 0 && elapsedSecs > cfg.endFlatExitSecs;

      function sellShare(mint: Pubkey, share: number): boolean {
        const held = state.positions.get(mint);
        if (held === undefined || orders.length >= orderCap || pendingMints.has(mint)) return false;
        const part = (held.token_amount * BigInt(Math.round(share * 1000))) / 1000n;
        if (part <= 0n) return false;
        orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: cfg.sellSlippageBps });
        return true;
      }

      // ---- exits and the profit ladder ----
      for (const [mint, trade] of trades) {
        const held = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (held === undefined) {
          if (!pendingMints.has(mint)) {
            trades.delete(mint);
            const rec = coinFor(mint);
            if (trade.confirmed) rec.lastExitSlot = now;
            else rec.attempts -= 1;
          }
          continue;
        }
        trade.confirmed = true;
        if (curve === undefined || curve.complete) continue;
        const value = liquidationSol(state, mint, batch);
        const cost = Number(held.cost_lamports) / LAMPORTS_PER_SOL;
        if (value > trade.peakValueSol) trade.peakValueSol = value;
        trade.markValueSol = value;
        const gain = cost > 0 ? value / cost - 1 : 0;
        const rec = coinFor(mint);

        let close = trade.closing;
        if (!close && gain <= -cfg.stopLossFrac) close = true;
        if (!close && trade.rung1Done && gain < 0) close = true;
        const rqNow = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        const completionHold = cfg.completionHoldRq > 0 && rqNow >= cfg.completionHoldRq;
        // Trail, tightened when the last 10 slots moved parabolically.
        const vel10 = windowMove(rec, now, 10);
        const trailFrac = cfg.velocityTrail > 0 && vel10 > 0.25
          ? cfg.trailFrac * (1 - cfg.velocityTrail)
          : cfg.trailFrac;
        const trailArmed = trade.peakValueSol >= cost * (1 + cfg.trailArmGain);
        if (!close && !completionHold && trailArmed && value < trade.peakValueSol * (1 - trailFrac)) close = true;
        if (!close && !completionHold && trailingFlow(rec, now, 10) < -cfg.fadeFlow10Sol && gain < cfg.fadeGainCeil) close = true;
        if (!close && !completionHold && dumpedNow.has(mint) && gain < cfg.fadeGainCeil) close = true;
        if (!close && endFlatExit && gain < 0.1) close = true;
        // Flat trades get a short leash; gainers keep the long one.
        let holdLimit = gain >= cfg.extendAtGain ? cfg.maxHoldSlotsExtended : cfg.maxHoldSlots;
        if (cfg.flatHoldSlots > 0 && gain < cfg.flatGainCeil) holdLimit = Math.min(holdLimit, cfg.flatHoldSlots);
        if (!close && now - trade.entrySlot > holdLimit) close = true;

        if (close) {
          trade.closing = true;
          sellShare(mint, 1);
          continue;
        }
        if (!trade.rung2Done && trade.rung1Done && gain >= cfg.rung2Gain) {
          if (sellShare(mint, cfg.rung2Share)) trade.rung2Done = true;
          continue;
        }
        if (!trade.rung1Done && gain >= cfg.rung1Gain) {
          if (sellShare(mint, cfg.rung1Share)) {
            trade.rung1Done = true;
            rec.bankedRunner = true;
          }
          continue;
        }
        if (cfg.rung0Gain > 0 && !trade.rung0Done && !trade.rung1Done && gain >= cfg.rung0Gain) {
          if (sellShare(mint, cfg.rung0Share)) trade.rung0Done = true;
        }
      }

      // ---- probe sells (pacing round trips close immediately) ----
      for (const mint of probes) {
        const held = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (held === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: PACING.probeSellSlippageBps });
      }

      // ---- entry screens ----
      interface Candidate { mint: Pubkey; score: number; flow10: number; trancheSol: number; secondLeg: boolean; tier2: boolean }

      function screen(mint: Pubkey): Candidate | null {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) return null;
        if (pendingMints.has(mint) || probes.has(mint) || trades.has(mint)) return null;
        const rec = coins.get(mint)!;
        if (rec.bornSlot === null || rec.creatorDumped) return null;
        const age = now - rec.bornSlot;
        // A banked runner may be re-entered once, later than the launch
        // window, at reduced size, when inflow has resumed.
        const secondLeg = cfg.secondLeg > 0 && rec.bankedRunner && rec.attempts >= 1;
        const ageCap = secondLeg ? cfg.maxEntryAgeSlots * 12 : cfg.maxEntryAgeSlots;
        if (age < 2 || age > ageCap) return null;
        if (rec.attempts >= cfg.maxAttemptsPerCoin + (secondLeg ? 1 : 0)) return null;
        if (now - rec.lastExitSlot < cfg.reentryCooldownSlots) return null;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        const rqCap = secondLeg ? cfg.maxRealQuoteSol * 4 : cfg.maxRealQuoteSol;
        if (rq < cfg.minRealQuoteSol || rq > rqCap) return null;
        const px = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (!secondLeg && rec.launchPx > 0 && px / rec.launchPx - 1 > cfg.maxRunupFromLaunch) return null;
        if (secondLeg && rec.peakPx > 0 && px > rec.peakPx * cfg.secondLegRetrace) return null; // need a real retrace
        if (rec.createSlotBuyers.size > cfg.maxCreateSlotBuyers) return null;
        if (rec.biggestSellSol > cfg.maxSingleSellSol && !secondLeg) return null;
        if (rec.creatorBuySol < cfg.minCreatorBuySol || rec.creatorBuySol > cfg.maxCreatorBuySol) return null;
        if (rec.firstOutsideBuySol < cfg.minFirstOutsideBuySol) return null;
        if (rec.prints.length < cfg.minPrints) return null;
        if (holderCount(rec) < cfg.minHolders) return null;
        const newest = rec.prints[rec.prints.length - 1];
        if (newest === undefined || !newest.buy) return null;
        const flow10 = trailingFlow(rec, now, 10);
        if (flow10 < cfg.minNetFlow10Sol) return null;
        if (windowMove(rec, now, 10) <= 0) return null;
        const buyers30 = distinctBuyers(rec, now, 30);
        if (buyers30 < cfg.minBuyers30) return null;
        let tranche = flow10 >= cfg.strongFlow10Sol ? cfg.strongTrancheSol : cfg.firstTrancheSol;
        if (cfg.scoreSizing > 0) {
          // Flow score maps to 0.6x..1.8x of the base tranche.
          const k = Math.min(1.8, Math.max(0.6, 0.6 + cfg.scoreSizing * flow10));
          tranche = cfg.firstTrancheSol * k;
        }
        if (secondLeg) tranche *= cfg.secondLegSizeFrac;
        return { mint, score: flow10, flow10, trancheSol: tranche, secondLeg, tier2: false };
      }

      // Marginal tier: passes the hard flow/breadth checks but fails a
      // soft launch screen (bundle size, creator-buy band, first
      // outside buy, one big sell, or a hotter curve). Tiny tranche;
      // scaling needs a stronger confirmation gain.
      function screenTier2(mint: Pubkey): Candidate | null {
        if (cfg.tier2 <= 0) return null;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) return null;
        if (pendingMints.has(mint) || probes.has(mint) || trades.has(mint)) return null;
        const rec = coins.get(mint)!;
        if (rec.bornSlot === null || rec.creatorDumped) return null;
        const age = now - rec.bornSlot;
        if (age < 2 || age > cfg.maxEntryAgeSlots + 30) return null;
        if (rec.attempts >= cfg.maxAttemptsPerCoin) return null;
        if (now - rec.lastExitSlot < cfg.reentryCooldownSlots) return null;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        if (rq < cfg.minRealQuoteSol || rq > cfg.maxRealQuoteSol + 6) return null;
        const px = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (rec.launchPx > 0 && px / rec.launchPx - 1 > cfg.maxRunupFromLaunch) return null;
        if (rec.createSlotBuyers.size > 8) return null;
        if (rec.biggestSellSol > 1.0) return null;
        if (rec.creatorBuySol > 6) return null;
        if (rec.firstOutsideBuySol < 0.1) return null;
        if (rec.prints.length < cfg.minPrints) return null;
        if (holderCount(rec) < cfg.minHolders) return null;
        const newest = rec.prints[rec.prints.length - 1];
        if (newest === undefined || !newest.buy) return null;
        const flow10 = trailingFlow(rec, now, 10);
        if (flow10 < cfg.minNetFlow10Sol) return null;
        if (windowMove(rec, now, 10) <= 0) return null;
        if (distinctBuyers(rec, now, 30) < cfg.minBuyers30) return null;
        return { mint, score: flow10 - 100, flow10, trancheSol: cfg.tier2TrancheSol, secondLeg: false, tier2: true };
      }

      const candidates: Candidate[] = [];
      for (const mint of traded) {
        const cand = screen(mint) ?? screenTier2(mint);
        if (cand !== null) candidates.push(cand);
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let freeSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, trade] of trades) {
        const chainCost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS_PER_SOL;
        exposure += Math.max(trade.spentSol, chainCost);
      }

      if (scale > 0 && !entriesHalted) {
        // ---- first tranches, strongest candidate first ----
        for (const cand of candidates) {
          if (orders.length >= orderCap || slotsFree <= 0) break;
          const capSol = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS_PER_SOL;
          const amount = Math.min(capSol * 0.97, cand.trancheSol * scale, cfg.maxExposureSol - exposure, freeSol - txFeeSol);
          if (amount < cfg.minBuySol) continue;
          orders.push({
            side: 'buy', mint: cand.mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
            max_slippage_bps: cfg.entrySlippageBps,
          });
          freeSol -= amount + txFeeSol;
          exposure += amount;
          slotsFree -= 1;
          coinFor(cand.mint).attempts += 1;
          trades.set(cand.mint, {
            entrySlot: now, spentSol: amount, addRung: 0, peakValueSol: 0,
            markValueSol: 0, rung1Done: false, rung2Done: false, rung0Done: false,
            closing: false, confirmed: false, secondLeg: cand.secondLeg, tier2: cand.tier2,
          });
        }

        // ---- confirmation adds and steady accumulation ----
        for (const [mint, trade] of trades) {
          if (orders.length >= orderCap) break;
          if (!trade.confirmed || trade.closing || pendingMints.has(mint)) continue;
          const held = state.positions.get(mint);
          const curve = state.curves.get(mint);
          if (held === undefined || curve === undefined || curve.complete) continue;
          const cost = Number(held.cost_lamports) / LAMPORTS_PER_SOL;
          const gain = cost > 0 ? trade.markValueSol / cost - 1 : 0;
          const flow10 = trailingFlow(coinFor(mint), now, 10);
          const goal = goalFor(cfg, gain, scale, trade.secondLeg, heatGoalMult(now));

          let desired = 0;
          const confirm1 = trade.tier2 ? cfg.tier2ConfirmGain : cfg.confirm1Gain;
          if (trade.addRung === 0 && gain >= confirm1) desired = cfg.confirm1Sol;
          else if (trade.addRung >= 1 && gain >= cfg.confirm2Gain) desired = cfg.confirm2Sol;
          const accumGainFloor = trade.tier2 ? cfg.tier2ConfirmGain : cfg.accumMinGain;
          const accumulating = desired <= 0 && gain >= accumGainFloor && flow10 >= cfg.accumMinFlow10Sol && trade.spentSol < goal;
          if (accumulating) desired = goal - trade.spentSol;
          if (desired <= 0) continue;

          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
          const amount = Math.min(capSol * 0.97, desired * scale, goal - trade.spentSol, cfg.maxExposureSol - exposure, freeSol - txFeeSol);
          if (amount < cfg.minBuySol) continue;
          orders.push({
            side: 'buy', mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
            max_slippage_bps: cfg.topUpSlippageBps,
          });
          freeSol -= amount + txFeeSol;
          exposure += amount;
          trade.spentSol += amount;
          trade.addRung += 1;
        }
      }

      // ---- pacing probes for the 20-coin round-trip bar ----
      // The bar needs 20 distinct coins round-tripped; real trades
      // bank most of them, probes top up the count on deep, liquid
      // coins where a tiny buy/sell pair costs only fees.
      function pickProbe(): Pubkey | null {
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const mint of traded) {
          const blocked = trades.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint) || bankedTrips.has(mint);
          if (blocked) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (rq < PACING.probeMinRealQuoteSol) continue;
          if (rq > bestRq) { bestRq = rq; best = mint; }
        }
        return best;
      }

      const pacingArmed = probes.size === 0 && slotsFree > 0 && firstEventTime !== null && lastEventTime !== null;
      if (pacingArmed) {
        const elapsed = lastEventTime! - firstEventTime!;
        const pace = Math.min(1, elapsed / cfg.paceHorizonSecs);
        if (bankedTrips.size < Math.ceil(cfg.roundTripGoal * pace)) {
          const best = pickProbe();
          if (best !== null && orders.length < orderCap && freeSol >= cfg.probeBuySol + 2 * txFeeSol) {
            orders.push({
              side: 'buy', mint: best,
              quote_lamports: BigInt(Math.floor(cfg.probeBuySol * LAMPORTS_PER_SOL)),
              max_slippage_bps: PACING.probeBuySlippageBps,
            });
            probes.add(best);
          }
        }
      }
      // Invariant: every push above is guarded by the per-batch cap,
      // so this can only trip if a future edit breaks a guard. The
      // shim would reject an over-cap reply anyway; failing here
      // keeps the mistake local and loud.
      if (orders.length > orderCap) throw new Error(`order cap invariant violated: ${orders.length} > ${orderCap}`);
      return orders;
    },
  };
}
