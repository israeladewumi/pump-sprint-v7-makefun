// Protocol shim for agent-fun/replay/v2, written for this entry.
//
// The grader runs `node /bot/main.ts` on Node 22, which strips erasable
// TypeScript types in place, so this file uses no enums, namespaces or
// parameter properties and needs no build step or dependency. main.ts
// hands runBot a strategy object; everything about the wire lives here.
//
//   import { runBot } from './vendor/makefun-bot.ts';
//
//   await runBot({
//     onHello(state) {},            // optional, once, before batch one
//     onBatch(state, batch) {       // per batch: orders for this slot
//       return [{ side: 'buy', mint, quote_lamports: 50_000_000n, max_slippage_bps: 500 }];
//     },
//     onDone(state, done) {},       // optional, once, no reply follows
//   });
//
// ------------------------------------------------------------------
// Protocol contract (agent-fun/replay/v2), as implemented below
// ------------------------------------------------------------------
//
// Framing. The harness speaks newline-delimited JSON on stdin. Each
// line is one message, at most MAX_HARNESS_LINE_BYTES of UTF-8 (the
// newline itself not counted); a single trailing carriage return is
// tolerated and dropped, and a final line without its newline is
// still delivered. Blank lines carry no meaning and are skipped. The
// bot answers on stdout, replies only, one line per batch, each at
// most MAX_BOT_LINE_BYTES. Diagnostics never go to stdout; use
// stderr (console.error) so the reply stream stays machine-clean.
//
// Message sequence. Exactly one hello opens the run: it names the
// protocol, the run seed, the coin universe, the starting capital,
// the caps (open positions, per-mint buy share of real reserves,
// orders per batch), the fill latency in slots and the fee schedule.
// Batches follow, each carrying a seq, a slot, that slot's chain
// events in chain order, marks for held or pending mints, the fills
// that resolved since the previous batch, and the account after those
// fills. A done message closes the run with the flattened final
// account; no reply follows it. A second hello, a batch or done
// before hello, an unknown message type, malformed JSON, an
// over-long line, invalid UTF-8, or input ending before done are all
// ProtocolErrors: the harness broke the contract, and the run stops.
//
// Batch handling. Before the strategy is consulted, the batch is
// shape-checked (safe-integer seq and slot, array events/marks/fills,
// an account with a positions array) and folded into BotState in a
// fixed order: pending orders named by fills are cleared; the
// account replaces cash and positions (zero-token positions drop
// out, the rest keep account order); marks refresh reserves unless
// they are older than what the curve already holds; then events
// apply in chain order. A CreateEvent installs a fresh curve at its
// initial reserves with real quote at zero and the trade count
// reset. A TradeEvent overwrites the curve's reserves with its
// post-trade values and increments the trade count. A CompleteEvent
// marks the curve complete, after which buys on it can only be
// rejected. Curves are kept in first-seen order, so iteration over
// state.curves is stable across runs. Only after this fold does
// onBatch run, which is what makes decision-time reads (reserves,
// cash, pending mints) mean "as of this batch".
//
// Orders and replies. onBatch returns order inputs: buys name a SOL
// amount to spend (curve fees included), sells name a token amount,
// both carry max_slippage_bps (0..10000) and optionally a client_id.
// Amounts may be bigint, a canonical decimal string or a safe
// integer; they are normalised to decimal strings on the wire. The
// shim validates every order before anything is sent: side must be
// buy or sell, no unknown keys, the mint must be a base58 address,
// the amount a u64, the slippage an integer in range, and a supplied
// client_id 1-64 characters of [A-Za-z0-9_-] not starting with `_`
// (ids starting with `_` belong to the harness's own closes:
// _complete_, _flatten_, _writeoff_). More orders than
// caps.max_orders_per_batch, or a serialised reply over
// MAX_BOT_LINE_BYTES, likewise raise OrderError here rather than
// failing the graded run. Missing client_ids are assigned o1, o2,
// ... from a counter that never reuses an id within the run and
// never collides with an explicit id elsewhere in the same reply.
// The reply echoes the batch seq and serialises order keys in the
// fixed order side, client_id, mint, amount, max_slippage_bps.
// Orders are recorded as pending before the reply is written, and
// stay pending until a later batch's fills resolve them.
//
// Accounting the strategy sizes against. state.cash is the account
// cash after the latest fills; pending orders are not deducted from
// it. freeCashLamports() subtracts, per pending order, one
// transaction fee (base plus priority, charged filled or not) and,
// for buys, the full buy amount. maxBuyLamports(mint) is the shared
// cap on this batch's buys on one mint: the mint's real quote
// reserves times caps.max_order_bps_of_real_reserve over 10000,
// integer-divided, and zero for unknown or complete curves.
// committedPositionCount() counts held mints plus mints with a buy
// pending, which is what caps.max_open_positions limits. Two market
// facts follow from the harness rules and shape the strategy: buys
// on one mint in one reply share that single cap, and the bot's own
// fills on one mint in one slot move the reserves for each other,
// so splitting an order never earns a better price than sending it
// whole. Market refusals (caps, cash, slippage, completed curves)
// are ordinary outcomes, not shim errors: they return in fills with
// status "rejected" and a reason, or "failed" when the transaction
// fee was paid but nothing traded.
//
// Determinism. Every entry is executed twice and the two action
// logs must match byte for byte. This file therefore reads no
// clock, no environment and no randomness; money arithmetic is
// bigint throughout; and every iteration follows insertion order
// (positions in account order, curves first-seen, pending in send
// order, orders in reply order). A strategy that needs randomness
// seeds it from state.hello.seed, the one sanctioned source.
//
// Errors. ProtocolError means the harness sent something this shim
// cannot follow. OrderError means the strategy returned something
// the harness would treat as a protocol violation. Either one
// rejects runBot's promise; left unhandled it ends the process with
// exit code 1, which is the correct loud failure for both cases.

export const PROTOCOL = 'agent-fun/replay/v2';
/** Longest harness line (hello/batch/done), UTF-8 bytes excluding the newline: 1 MiB. */
export const MAX_HARNESS_LINE_BYTES = 1_048_576;
/** Longest bot reply line, UTF-8 bytes excluding the newline: 64 KiB. */
export const MAX_BOT_LINE_BYTES = 65_536;
export const PUMP_PROGRAM_ID = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const LAMPORTS_PER_SOL = 1_000_000_000n;
/** Basis points in a whole: 10_000 bps = 100%. */
export const BPS = 10_000n;
export const U64_MAX = 18_446_744_073_709_551_615n;

// ------------------------------------------------------------------ wire shapes

/** A u64 carried as a canonical decimal string; read it with BigInt. */
export type U64 = string;
/** An i64 carried as a canonical decimal string. */
export type I64 = string;
/** A base58 Solana address. */
export type Pubkey = string;

export interface Universe {
  program: typeof PUMP_PROGRAM_ID;
  quote: 'SOL';
  /** Mayhem-mode coins are never delivered. */
  mayhem: 'excluded';
  /** Cashback-enabled coins are never delivered. */
  exclude_cashback: true;
  /** A mint is in the universe iff sha256(base58 mint) as a big-endian integer mod modulus equals residue. */
  sample: { hash: 'sha256'; modulus: number; residue: number };
}

export interface Caps {
  max_open_positions: number;
  /**
   * The buys on one mint in one reply may together spend at most this share
   * (bps) of the mint's real SOL reserve at decision time; in reply order, a
   * buy that would take the total past it is rejected (max_order_size) and
   * does not count toward it.
   */
  max_order_bps_of_real_reserve: number;
  /**
   * Orders beyond this many in one reply are rejected
   * (max_orders_per_batch). This shim refuses such a reply up front:
   * returning more from onBatch throws OrderError.
   */
  max_orders_per_batch: number;
  shorts: false;
  leverage: false;
}

export interface Fees {
  protocol_bps_fallback: number;
  creator_bps_fallback: number;
  base_fee_lamports: U64;
  priority_fee_lamports: U64;
  /** Share of orders whose transaction fails (seeded), in bps. */
  failed_tx_bps: number;
}

export interface Hello {
  type: 'hello';
  protocol: typeof PROTOCOL;
  /** The run's seed (u64): the only randomness source a bot may use. */
  seed: U64;
  universe: Universe;
  capital: { lamports: U64 };
  caps: Caps;
  /** Orders decided on the batch for slot s fill at slot s + latency_slots. */
  latency_slots: number;
  fees: Fees;
}

export interface Shareholder {
  address: Pubkey;
  share_bps: number;
}

/** Collector-added metadata present on every decoded event. */
export interface ChainMeta {
  slot: number;
  signature: string;
  block_time: number | null;
  /** 0-based position of the event in its mint's event chain. */
  chain_seq: number;
}

/** A trade on a curve. Reserves are post-trade; on SOL curves the *_quote_* fields are the ones to use. */
export interface TradeEventRecord extends ChainMeta {
  event: 'TradeEvent';
  mint: Pubkey;
  sol_amount: U64;
  token_amount: U64;
  is_buy: boolean;
  user: Pubkey;
  timestamp: I64;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
  real_sol_reserves: U64;
  real_token_reserves: U64;
  fee_recipient: Pubkey;
  fee_basis_points: U64;
  fee: U64;
  creator: Pubkey;
  creator_fee_basis_points: U64;
  creator_fee: U64;
  track_volume: boolean;
  total_unclaimed_tokens: U64;
  total_claimed_tokens: U64;
  current_sol_volume: U64;
  last_update_timestamp: I64;
  ix_name: string;
  mayhem_mode: boolean;
  cashback_fee_basis_points: U64;
  cashback: U64;
  buyback_fee_basis_points: U64;
  buyback_fee: U64;
  shareholders: Shareholder[];
  quote_mint: Pubkey;
  quote_amount: U64;
  virtual_quote_reserves: U64;
  real_quote_reserves: U64;
  holder_rewards_bps: U64;
  holder_rewards: U64;
  creator_fee_unclaimed: U64;
}

/** A new curve at its initial reserves (real SOL starts at 0). */
export interface CreateEventRecord extends ChainMeta {
  event: 'CreateEvent';
  name: string;
  symbol: string;
  uri: string;
  mint: Pubkey;
  bonding_curve: Pubkey;
  user: Pubkey;
  creator: Pubkey;
  timestamp: I64;
  virtual_token_reserves: U64;
  virtual_sol_reserves: U64;
  real_token_reserves: U64;
  token_total_supply: U64;
  token_program: Pubkey;
  is_mayhem_mode: boolean;
  is_cashback_enabled: boolean;
  quote_mint: Pubkey;
  virtual_quote_reserves: U64;
  creator_fee_bps: U64;
  is_holder_reward: boolean;
  depth: number;
}

/** The curve completed (migrated): its tradable life is over and positions in it are closed. */
export interface CompleteEventRecord extends ChainMeta {
  event: 'CompleteEvent';
  user: Pubkey;
  mint: Pubkey;
  bonding_curve: Pubkey;
  timestamp: I64;
  quote_mint: Pubkey;
}

export type ChainEvent = TradeEventRecord | CreateEventRecord | CompleteEventRecord;

/** Latest post-trade reserves of a mint the bot holds or has an order pending in. */
export interface Mark {
  mint: Pubkey;
  /** Slot of the trade these reserves follow. */
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

export interface Position {
  mint: Pubkey;
  token_amount: U64;
  /** SOL spent on the tokens still held, fees included. */
  cost_lamports: U64;
}

export interface Account {
  cash_lamports: U64;
  positions: Position[];
}

export type Side = 'buy' | 'sell';

export const REJECT_REASONS = [
  'max_slippage',
  'max_open_positions',
  'max_order_size',
  'max_orders_per_batch',
  'insufficient_cash',
  'insufficient_tokens',
  'not_in_universe',
  'token_complete',
  'zero_amount',
  'duplicate_client_id',
  'after_end',
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

/**
 * How an order resolved: filled, rejected (nothing paid) or failed (tx fees
 * paid, nothing traded). The harness's own closes arrive as sell fills too,
 * with client_id `_complete_<n>` (curve completed), `_flatten_<n>` (replay
 * ended) or `_writeoff_<n>` (close would not cover its tx fees: tokens
 * written off, quote_lamports "0").
 */
export interface Fill {
  /** Your order's client_id, or a harness close's (`_complete_<n>`, `_flatten_<n>`, `_writeoff_<n>`). */
  client_id: string;
  mint: Pubkey;
  side: Side;
  status: 'filled' | 'rejected' | 'failed';
  /** Set exactly when status is rejected. */
  reason: RejectReason | null;
  /** Slot of the batch the order was decided on. */
  decided_slot: number;
  /** Slot it resolved at. */
  slot: number;
  /** Buy: SOL spent, fees included. Sell: SOL received, fees deducted. "0" unless filled. */
  quote_lamports: U64;
  /** Buy: tokens received. Sell: tokens sold. "0" unless filled. */
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

export interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  /** This slot's universe events in chain order. */
  events: ChainEvent[];
  marks: Mark[];
  /** Orders that resolved since the previous batch, in resolution order. */
  fills: Fill[];
  /** The account after those fills. */
  account: Account;
}

export interface Done {
  type: 'done';
  seq: number;
  reason: 'end_of_data' | 'aborted';
  /** The final account after flattening. */
  account: Account;
}

export type HarnessMessage = Hello | Batch | Done;

export interface BuyOrder {
  side: 'buy';
  client_id: string;
  mint: Pubkey;
  /** SOL to spend, curve fees included. */
  quote_lamports: U64;
  max_slippage_bps: number;
}

export interface SellOrder {
  side: 'sell';
  client_id: string;
  mint: Pubkey;
  token_amount: U64;
  max_slippage_bps: number;
}

export type Order = BuyOrder | SellOrder;

export interface Reply {
  type: 'reply';
  seq: number;
  orders: Order[];
}

// ------------------------------------------------------------------ strategy-facing orders

/** bigint, a u64 decimal string, or a non-negative safe integer. */
export type Amount = bigint | string | number;

export interface BuyInput {
  side: 'buy';
  mint: Pubkey;
  /** SOL to spend, curve fees included. */
  quote_lamports: Amount;
  /** Reject the fill when its output is worse than decision-time reserves give by more than this. */
  max_slippage_bps: number;
  /**
   * 1-64 of [A-Za-z0-9_-], not starting with `_` (reserved for harness
   * closes), unique in the run; assigned here (o1, o2, ...) when omitted.
   */
  client_id?: string;
}

export interface SellInput {
  side: 'sell';
  mint: Pubkey;
  /** Tokens to sell. */
  token_amount: Amount;
  max_slippage_bps: number;
  /** As on a buy: never starting with `_`, unique in the run, assigned when omitted. */
  client_id?: string;
}

export type OrderInput = BuyInput | SellInput;

// ------------------------------------------------------------------ errors

/** The harness sent something this shim cannot follow (wrong protocol, malformed line, bad message order). */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

/** The bot returned something the harness would treat as a protocol violation. */
export class OrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderError';
  }
}

// ------------------------------------------------------------------ state

/** A bonding curve the bot has seen, at its latest known reserves. */
export interface Curve {
  readonly mint: Pubkey;
  /** Slot of its CreateEvent; null when the mint was first seen through a trade or a mark. */
  created_slot: number | null;
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
  real_token_reserves: bigint;
  real_quote_reserves: bigint;
  /** Slot of the trade the reserves follow (the create slot until the first trade). */
  reserves_slot: number;
  /** TradeEvents seen on it. */
  trades: number;
  /** Its CompleteEvent arrived: no more orders (they would be rejected token_complete). */
  complete: boolean;
}

/** A held position, as the latest account reports it. */
export interface Holding {
  token_amount: bigint;
  cost_lamports: bigint;
}

/** An order sent and not yet reported back in a fill. */
export interface PendingOrder {
  readonly order: Order;
  /** Seq and slot of the batch it was decided on. */
  readonly seq: number;
  readonly decided_slot: number;
}

const DECIMAL_U64 = /^(0|[1-9][0-9]{0,19})$/;
const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** 1-64 of [A-Za-z0-9_-], not starting with `_`: ids starting with `_` are the harness's closes. */
const CLIENT_ID_SHAPE = /^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/;
/** Slippage tolerance ceiling: 10_000 bps accepts any fill price. */
const MAX_SLIPPAGE_BPS = 10_000;
/** Assigned client ids are this prefix plus a run-wide counter: o1, o2, ... */
const CLIENT_ID_PREFIX = 'o';
/** Line framing bytes: lines end at 0x0a; one trailing 0x0d is dropped. */
const NEWLINE_BYTE = 0x0a;
const CARRIAGE_RETURN_BYTE = 0x0d;

// Internal consistency guard. Every call site checks a property the
// preceding code already guarantees, so a failure here means this file
// was edited into inconsistency, never that the harness or the strategy
// sent something unusual (those paths raise ProtocolError/OrderError).
function invariant(condition: boolean, what: string): void {
  if (!condition) throw new Error(`makefun-bot invariant violated: ${what}`);
}

// A curve record at zero reserves; the caller installs real reserves next.
function blankCurve(mint: Pubkey, createdSlot: number | null, reservesSlot: number): Curve {
  return {
    mint,
    created_slot: createdSlot,
    virtual_token_reserves: 0n,
    virtual_quote_reserves: 0n,
    real_token_reserves: 0n,
    real_quote_reserves: 0n,
    reserves_slot: reservesSlot,
    trades: 0,
    complete: false,
  };
}

// Copy the four reserve fields from a mark or event onto a curve record.
function installReserves(
  curve: Curve,
  virtualToken: U64,
  virtualQuote: U64,
  realToken: U64,
  realQuote: U64,
  slot: number,
): void {
  curve.virtual_token_reserves = BigInt(virtualToken);
  curve.virtual_quote_reserves = BigInt(virtualQuote);
  curve.real_token_reserves = BigInt(realToken);
  curve.real_quote_reserves = BigInt(realQuote);
  curve.reserves_slot = slot;
}

/**
 * Everything the bot knows, kept current by runBot before each callback.
 * It can also be driven directly to unit-test a strategy:
 * `const s = new BotState(hello); s.applyBatch(batch); bot.onBatch(s, batch)`.
 */
export class BotState {
  readonly hello: Hello;
  /** Seq of the batch being answered (-1 before the first batch). */
  seq = -1;
  /** Slot of the batch being answered (-1 before the first batch). */
  slot = -1;
  /** The account as of the latest batch (or done). */
  account: Account;
  /** account.cash_lamports as a bigint. Pending orders are not deducted: see freeCashLamports. */
  cash: bigint;
  /** Positions with tokens, by mint, in the account's order. */
  readonly positions = new Map<Pubkey, Holding>();
  /** Every curve seen, by mint, in first-seen order. */
  readonly curves = new Map<Pubkey, Curve>();
  /** Orders sent and not yet reported in a fill, by client_id, in send order. */
  readonly pending = new Map<string, PendingOrder>();
  #spentIds = new Set<string>();
  #idCursor = 1;

  constructor(hello: Hello) {
    this.hello = hello;
    this.account = { cash_lamports: hello.capital.lamports, positions: [] };
    this.cash = BigInt(hello.capital.lamports);
  }

  /** A fresh client_id (o1, o2, ...), never one already used in this run and never starting with `_`. */
  clientId(): string {
    const id = this.#mintId(null);
    this.#spentIds.add(id);
    return id;
  }

  /** Base + priority fee every sent order pays, filled or not. */
  txFeeLamports(): bigint {
    return BigInt(this.hello.fees.base_fee_lamports) + BigInt(this.hello.fees.priority_fee_lamports);
  }

  /**
   * The size cap on this mint now: the most this batch's buys on it may spend
   * together (the sum of their quote_lamports); 0n when unknown or complete.
   */
  maxBuyLamports(mint: Pubkey): bigint {
    const curve = this.curves.get(mint);
    if (curve === undefined || curve.complete) return 0n;
    const cap = (curve.real_quote_reserves * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / BPS;
    invariant(cap >= 0n, 'buy cap is never negative');
    return cap;
  }

  /** Mints held plus mints with a buy pending: what counts against caps.max_open_positions. */
  committedPositionCount(): number {
    const committed = new Set<Pubkey>(this.positions.keys());
    for (const entry of this.pending.values()) {
      if (entry.order.side === 'buy') committed.add(entry.order.mint);
    }
    return committed.size;
  }

  /** Cash minus what pending orders will take if they fill (buy amounts and every tx fee). May go negative. */
  freeCashLamports(): bigint {
    const fee = this.txFeeLamports();
    let free = this.cash;
    for (const entry of this.pending.values()) {
      free -= fee;
      if (entry.order.side === 'buy') free -= BigInt(entry.order.quote_lamports);
    }
    return free;
  }

  /**
   * Fold a batch in, in wire order: fills clear pending orders, the account
   * replaces cash and positions, marks refresh held curves, then events
   * advance every curve they touch. runBot calls this before onBatch.
   */
  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const fill of batch.fills) this.pending.delete(fill.client_id);
    this.#adoptAccount(batch.account);
    for (const mark of batch.marks) this.#absorbMark(mark);
    for (const event of batch.events) this.#absorbEvent(event);
  }

  /** Fold the final account in. runBot calls this before onDone. */
  applyDone(done: Done): void {
    this.seq = done.seq;
    this.#adoptAccount(done.account);
  }

  /**
   * Validate what onBatch returned and turn it into wire orders, assigning
   * missing client_ids. Throws OrderError on anything the harness would call
   * a protocol violation, and on more orders than
   * hello.caps.max_orders_per_batch. Does not record the orders.
   */
  toOrders(result: unknown): Order[] {
    if (result === undefined || result === null) return [];
    if (!Array.isArray(result)) {
      throw new OrderError(`batch ${this.seq}: onBatch must return an array of orders, got ${describeValue(result)}`);
    }
    const cap = this.hello.caps.max_orders_per_batch;
    if (result.length > cap) {
      throw new OrderError(
        `batch ${this.seq}: onBatch returned ${result.length} orders, over hello.caps.max_orders_per_batch (${cap}); ` +
          `the harness rejects the orders past the cap and fails the run on a reply far over it, so send at most ${cap} per batch`,
      );
    }
    const validated = result.map((raw: unknown, index: number) => validateOrder(raw, `batch ${this.seq} order ${index}`));
    invariant(validated.length === result.length && validated.length <= cap, 'validated order count within cap');
    // Reserve every explicit id in the reply before assigning any missing
    // one, so an assigned id can never collide with a later explicit id.
    const reserved = new Set<string>();
    for (const order of validated) {
      if (order.client_id !== undefined) reserved.add(order.client_id);
    }
    return validated.map((order) => {
      const client_id = order.client_id ?? this.#mintId(reserved);
      invariant(CLIENT_ID_SHAPE.test(client_id), `assigned client_id ${client_id} has the wire shape`);
      invariant(BigInt(order.amount).toString() === order.amount, 'order amount is canonical decimal');
      reserved.add(client_id);
      return order.side === 'buy'
        ? { side: 'buy', client_id, mint: order.mint, quote_lamports: order.amount, max_slippage_bps: order.max_slippage_bps }
        : { side: 'sell', client_id, mint: order.mint, token_amount: order.amount, max_slippage_bps: order.max_slippage_bps };
    });
  }

  /** Record orders as sent on the current batch: they stay in `pending` until their fill arrives. */
  recordOrders(orders: readonly Order[]): void {
    invariant(orders.length <= this.hello.caps.max_orders_per_batch, 'recorded orders within the per-batch cap');
    for (const order of orders) {
      invariant(CLIENT_ID_SHAPE.test(order.client_id), `recorded client_id ${order.client_id} has the wire shape`);
      this.#spentIds.add(order.client_id);
      this.pending.set(order.client_id, { order, seq: this.seq, decided_slot: this.slot });
    }
  }

  // Next o<n> id, skipping ids spent earlier in the run and ids reserved
  // by the reply being built. The cursor only moves forward.
  #mintId(reserved: Set<string> | null): string {
    for (;;) {
      const candidate = `${CLIENT_ID_PREFIX}${this.#idCursor++}`;
      if (!this.#spentIds.has(candidate) && (reserved === null || !reserved.has(candidate))) return candidate;
    }
  }

  // Fetch a curve, creating a blank record on first sight. Setting an
  // existing mint keeps its place in the Map's first-seen order.
  #curveFor(mint: Pubkey, createdSlot: number | null, reservesSlot: number): Curve {
    const existing = this.curves.get(mint);
    if (existing !== undefined) return existing;
    const curve = blankCurve(mint, createdSlot, reservesSlot);
    this.curves.set(mint, curve);
    return curve;
  }

  #absorbMark(mark: Mark): void {
    const known = this.curves.get(mark.mint);
    if (known !== undefined && mark.slot < known.reserves_slot) return; // stale mark
    const curve = known ?? this.#curveFor(mark.mint, null, mark.slot);
    installReserves(curve, mark.virtual_token_reserves, mark.virtual_quote_reserves, mark.real_token_reserves, mark.real_quote_reserves, mark.slot);
    invariant(curve.reserves_slot === mark.slot, 'mark install stamps its slot');
  }

  #absorbEvent(event: ChainEvent): void {
    if (event.event === 'CreateEvent') {
      // A create installs a fresh record: initial reserves, real quote 0,
      // trade count back to zero.
      const curve = blankCurve(event.mint, event.slot, event.slot);
      installReserves(curve, event.virtual_token_reserves, event.virtual_quote_reserves, event.real_token_reserves, '0', event.slot);
      this.curves.set(event.mint, curve);
      return;
    }
    if (event.event === 'TradeEvent') {
      const curve = this.#curveFor(event.mint, null, event.slot);
      installReserves(curve, event.virtual_token_reserves, event.virtual_quote_reserves, event.real_token_reserves, event.real_quote_reserves, event.slot);
      curve.trades += 1;
      return;
    }
    this.#curveFor(event.mint, null, event.slot).complete = true;
  }

  #adoptAccount(account: Account): void {
    this.account = account;
    this.cash = BigInt(account.cash_lamports);
    this.positions.clear();
    for (const position of account.positions) {
      const tokens = BigInt(position.token_amount);
      if (tokens > 0n) {
        this.positions.set(position.mint, { token_amount: tokens, cost_lamports: BigInt(position.cost_lamports) });
      }
    }
  }
}

// ------------------------------------------------------------------ order validation

interface ValidatedOrder {
  readonly side: Side;
  readonly client_id: string | undefined;
  readonly mint: Pubkey;
  readonly amount: U64;
  readonly max_slippage_bps: number;
}

const BUY_FIELDS = new Set(['side', 'client_id', 'mint', 'quote_lamports', 'max_slippage_bps']);
const SELL_FIELDS = new Set(['side', 'client_id', 'mint', 'token_amount', 'max_slippage_bps']);

function validateOrder(value: unknown, where: string): ValidatedOrder {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new OrderError(`${where}: expected an order object, got ${describeValue(value)}`);
  }
  const raw = value as Record<string, unknown>;
  if (raw.side !== 'buy' && raw.side !== 'sell') {
    throw new OrderError(`${where}: side must be "buy" or "sell", got ${describeValue(raw.side)}`);
  }
  const allowed = raw.side === 'buy' ? BUY_FIELDS : SELL_FIELDS;
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new OrderError(`${where}: unknown key "${key}" on a ${raw.side} order`);
  }
  if (typeof raw.mint !== 'string' || !BASE58_ADDRESS.test(raw.mint)) {
    throw new OrderError(`${where}: mint must be a base58 address, got ${describeValue(raw.mint)}`);
  }
  const amountField = raw.side === 'buy' ? 'quote_lamports' : 'token_amount';
  const amount = toU64(raw[amountField], `${where}: ${amountField}`);
  const bps = raw.max_slippage_bps;
  if (typeof bps !== 'number' || !Number.isInteger(bps) || bps < 0 || bps > MAX_SLIPPAGE_BPS) {
    throw new OrderError(`${where}: max_slippage_bps must be an integer 0..10000, got ${describeValue(bps)}`);
  }
  let client_id: string | undefined;
  if (raw.client_id !== undefined) {
    if (typeof raw.client_id !== 'string' || !CLIENT_ID_SHAPE.test(raw.client_id)) {
      throw new OrderError(
        `${where}: client_id must be 1-64 of [A-Za-z0-9_-] not starting with _ (reserved for the harness's closes), got ${describeValue(raw.client_id)}`,
      );
    }
    client_id = raw.client_id;
  }
  return { side: raw.side, client_id, mint: raw.mint, amount, max_slippage_bps: bps };
}

/** An amount as a canonical u64 decimal string; throws OrderError when it is not one. */
export function toU64(value: unknown, what = 'amount'): U64 {
  let parsed: bigint | null = null;
  if (typeof value === 'bigint') parsed = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) parsed = BigInt(value);
  else if (typeof value === 'string' && DECIMAL_U64.test(value)) parsed = BigInt(value);
  if (parsed === null || parsed < 0n || parsed > U64_MAX) {
    throw new OrderError(`${what} must be a u64 (bigint, decimal string or safe integer), got ${describeValue(value)}`);
  }
  return parsed.toString();
}

// Short rendering of an offending value for error messages.
function describeValue(value: unknown): string {
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'string') return JSON.stringify(value.length > 80 ? `${value.slice(0, 77)}...` : value);
  if (value === null || typeof value !== 'object') return String(value);
  return Array.isArray(value) ? 'an array' : 'an object';
}

// ------------------------------------------------------------------ line framing

/**
 * Split a byte stream into lines (`\n`-terminated, a trailing `\r` dropped),
 * each decoded as strict UTF-8. A line longer than maxBytes throws
 * ProtocolError; an unterminated last line is yielded at end of input.
 */
export async function* readLines(
  input: AsyncIterable<Uint8Array | string>,
  maxBytes = MAX_HARNESS_LINE_BYTES,
): AsyncGenerator<string> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  // Bytes of the line being accumulated, as the pieces they arrived in.
  let pieces: Uint8Array[] = [];
  let buffered = 0;
  let completed = 0;

  const finishLine = (tail: Uint8Array): string => {
    let bytes: Uint8Array;
    if (pieces.length === 0) {
      bytes = tail;
    } else {
      bytes = new Uint8Array(buffered);
      let offset = 0;
      for (const piece of pieces) {
        bytes.set(piece, offset);
        offset += piece.byteLength;
      }
      bytes.set(tail, offset);
    }
    pieces = [];
    buffered = 0;
    completed++;
    if (bytes.byteLength > 0 && bytes[bytes.byteLength - 1] === CARRIAGE_RETURN_BYTE) {
      bytes = bytes.subarray(0, bytes.byteLength - 1);
    }
    try {
      return decoder.decode(bytes);
    } catch {
      throw new ProtocolError(`input line ${completed} is not valid UTF-8`);
    }
  };
  const oversize = (seen: number): ProtocolError =>
    new ProtocolError(`input line ${completed + 1} is over ${maxBytes} bytes (${seen} so far)`);

  for await (const chunk of input) {
    const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
    let cursor = 0;
    for (;;) {
      const newline = bytes.indexOf(NEWLINE_BYTE, cursor);
      if (newline === -1) break;
      const piece = bytes.subarray(cursor, newline);
      if (buffered + piece.byteLength > maxBytes) throw oversize(buffered + piece.byteLength);
      buffered += piece.byteLength;
      yield finishLine(piece);
      cursor = newline + 1;
    }
    if (cursor < bytes.byteLength) {
      const rest = new Uint8Array(bytes.subarray(cursor));
      buffered += rest.byteLength;
      if (buffered > maxBytes) throw oversize(buffered);
      pieces.push(rest);
    }
  }
  if (buffered > 0) yield finishLine(new Uint8Array(0));
}

/** Where replies go: process.stdout by default. A false from write() waits for 'drain' when once() exists. */
export interface LineWriter {
  write(chunk: string): unknown;
  once?(event: 'drain', listener: () => void): unknown;
}

export interface BotIO {
  /** Harness lines; process.stdin by default. */
  input?: AsyncIterable<Uint8Array | string>;
  /** Replies; process.stdout by default. */
  output?: LineWriter;
}

export type OrdersResult = readonly OrderInput[] | void | null | undefined;

export interface Bot {
  /** Once, after hello and before the first batch. */
  onHello?(state: BotState): void | Promise<void>;
  /** Once per batch, after state took the batch in: the orders to send. Nothing returned = no orders. */
  onBatch(state: BotState, batch: Batch): OrdersResult | Promise<OrdersResult>;
  /** Once, after the final account (positions already flattened) took effect. No reply is sent. */
  onDone?(state: BotState, done: Done): void | Promise<void>;
}

export interface RunResult {
  state: BotState;
  done: Done;
  /** Batches answered. */
  batches: number;
}

// ------------------------------------------------------------------ the run loop

/**
 * Speak agent-fun/replay/v2 on stdin/stdout until done, then stop reading
 * and resolve (the process exits once stdout drains, even when the harness
 * keeps stdin open). Rejects with ProtocolError, OrderError or whatever a
 * callback threw; unhandled, that ends the process with exit code 1.
 */
export async function runBot(bot: Bot, io: BotIO = {}): Promise<RunResult> {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const encoder = new TextEncoder();
  let state: BotState | null = null;
  let batches = 0;
  let lineNo = 0;

  for await (const line of readLines(input)) {
    lineNo++;
    if (line.trim() === '') continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      throw new ProtocolError(`input line ${lineNo} is not JSON`);
    }
    const type =
      typeof message === 'object' && message !== null && !Array.isArray(message)
        ? (message as { type?: unknown }).type
        : undefined;

    if (type === 'hello') {
      const hello = message as Hello;
      if (state !== null) throw new ProtocolError(`input line ${lineNo}: a second hello`);
      if (hello.protocol !== PROTOCOL) {
        throw new ProtocolError(`the harness speaks ${describeValue(hello.protocol)}; this shim speaks ${PROTOCOL}`);
      }
      state = new BotState(hello);
      await bot.onHello?.(state);
    } else if (type === 'batch') {
      const batch = message as Batch;
      if (state === null) throw new ProtocolError(`input line ${lineNo}: a batch before hello`);
      assertBatchShape(batch, lineNo);
      state.applyBatch(batch);
      const orders = state.toOrders(await bot.onBatch(state, batch));
      const reply: Reply = { type: 'reply', seq: batch.seq, orders };
      const text = JSON.stringify(reply);
      const bytes = encoder.encode(text).byteLength;
      if (bytes > MAX_BOT_LINE_BYTES) {
        throw new OrderError(
          `batch ${batch.seq}: the reply is ${bytes} bytes (max ${MAX_BOT_LINE_BYTES}); send fewer orders (caps.max_orders_per_batch is ${state.hello.caps.max_orders_per_batch})`,
        );
      }
      state.recordOrders(orders);
      await flushLine(output, `${text}\n`);
      batches++;
    } else if (type === 'done') {
      const done = message as Done;
      if (state === null) throw new ProtocolError(`input line ${lineNo}: done before hello`);
      state.applyDone(done);
      await bot.onDone?.(state, done);
      return { state, done, batches };
    } else {
      throw new ProtocolError(`input line ${lineNo}: unknown message type ${describeValue(type)}`);
    }
  }
  throw new ProtocolError(state === null ? 'input ended before hello' : `input ended before done (after ${batches} batches)`);
}

function assertBatchShape(batch: Batch, lineNo: number): void {
  const sound =
    Number.isSafeInteger(batch.seq) &&
    Number.isSafeInteger(batch.slot) &&
    Array.isArray(batch.events) &&
    Array.isArray(batch.marks) &&
    Array.isArray(batch.fills) &&
    typeof batch.account === 'object' &&
    batch.account !== null &&
    Array.isArray(batch.account.positions);
  if (!sound) throw new ProtocolError(`input line ${lineNo}: malformed batch`);
}

// Write one reply line, honouring backpressure when the writer offers it.
function flushLine(output: LineWriter, text: string): Promise<void> | void {
  const accepted = output.write(text);
  if (accepted === false && typeof output.once === 'function') {
    const once = output.once.bind(output);
    return new Promise<void>((resolve) => {
      once('drain', resolve);
    });
  }
}
