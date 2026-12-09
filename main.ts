// Pump.fun 6H Paper Sprint — fast-exit scalper, written from scratch.
//
// Strategy: a small-stake breakout scalper on fresh pump.fun curves.
//   * Enter: the first time a coin's real SOL reserve passes 1 SOL
//     (seen on a TradeEvent), buy exactly 0.01 SOL of it, once per mint,
//     while the breakout is still fresh (within 20 slots of first sight)
//     and an open-position slot and the cash are free.
//   * Exit: sell the whole position as soon as the curve price is up
//     25% on the entry price, or, failing that, 10 slots after the buy
//     filled — whichever comes first. No position is ever held hoping for
//     a recovery; the forced exit caps how long a loser can bleed.
//   * Fees are the enemy at this size (about 1.25% curve fees per side
//     plus a flat transaction fee per order), so the +25% take-profit is
//     what has to carry the round trips that exit flat or down.
//   * Fully deterministic: every decision comes from the replay data
//     (slots, reserves, fills). No clock, no environment, no randomness.
//     The same input stream always produces the same action log.
//
// Limits respected: at most 5 open positions, at most 16 orders per
// batch, one buy per mint, buys capped at 1% of the mint's real SOL
// reserve (0.01 SOL at exactly 1 SOL of real reserve, so the stake
// always fits the cap at the trigger). The harness flattens whatever
// is still open when the data ends.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

/** SOL spent on each coin: 0.01 SOL, the guardrail's minimum round trip. */
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 100n;
/** Enter once a coin's real SOL reserve first passes 1 SOL. */
const TRIGGER_REAL_SOL = LAMPORTS_PER_SOL;
/** Take profit at +25%: sell when price >= (5 / 4) * entry price. */
const TAKE_PROFIT_NUM = 5n;
const TAKE_PROFIT_DEN = 4n;
/** Forced exit this many slots after the buy filled. */
const MAX_HOLD_SLOTS = 10;
/** Wide-open slippage so a fill is never refused for the price moving
 *  in the two slots of latency; exits especially must not be rejected. */
const MAX_SLIPPAGE_BPS = 10_000;
/** Only chase a breakout this soon after first seeing it at/above 1 SOL;
 *  a stale breakout is a different, worse trade. */
const CROSSING_FRESH_SLOTS = 20;

/** What a filled buy cost, in the fill's own numbers. */
interface Entry {
  /** SOL spent, curve fees included. */
  quote: bigint;
  /** Tokens received. */
  tokens: bigint;
  /** Slot the buy filled. */
  slot: number;
}

/** Slot we first saw each mint at or above the 1 SOL trigger. */
const crossedAt = new Map<string, number>();
/** Mints with a buy decided (sent, not yet resolved). */
const decided = new Set<string>();
/** Mints with a filled buy we still hold, with their entry price. */
const entries = new Map<string, Entry>();
/** Mints with a sell sent and not yet resolved. */
const exiting = new Set<string>();
/** client_id -> mint, for buys still in flight. */
const pendingBuys = new Map<string, string>();
/** client_id -> mint, for sells still in flight. */
const pendingSells = new Map<string, string>();

let orderSeq = 0;

/** Fold this batch's fills into the bookkeeping above. */
function recordFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const buyMint = pendingBuys.get(fill.client_id);
    if (buyMint !== undefined) {
      pendingBuys.delete(fill.client_id);
      if (fill.status === 'filled' && BigInt(fill.token_amount) > 0n) {
        entries.set(buyMint, {
          quote: BigInt(fill.quote_lamports),
          tokens: BigInt(fill.token_amount),
          slot: fill.slot,
        });
      } else {
        // Rejected or failed: the coin may be tried again while its
        // breakout is still fresh.
        decided.delete(buyMint);
      }
      continue;
    }
    const sellMint = pendingSells.get(fill.client_id);
    if (sellMint !== undefined) {
      pendingSells.delete(fill.client_id);
      if (fill.status === 'filled') {
        entries.delete(sellMint);
        exiting.delete(sellMint);
      } else {
        // Rejected or failed: try the exit again on the next batch.
        exiting.delete(sellMint);
      }
    }
  }
}

/** Drop entry records for positions the harness already closed
 *  (curve completed, replay flattened) so they cannot sell twice. */
function syncEntries(state: BotState): void {
  for (const mint of [...entries.keys()]) {
    if (!state.positions.has(mint) && !pendingSells.has(mint)) {
      entries.delete(mint);
      exiting.delete(mint);
    }
  }
}

/** Current curve price >= (5 / 4) * entry price, compared in integers:
 *  curQ / curT >= (5 / 4) * (entryQ / entryT)
 *  <=> curQ * entryT * 4 >= curT * entryQ * 5. */
function atTakeProfit(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }, entry: Entry): boolean {
  return (
    curve.virtual_quote_reserves * entry.tokens * TAKE_PROFIT_DEN >=
    curve.virtual_token_reserves * entry.quote * TAKE_PROFIT_NUM
  );
}

await runBot({
  onBatch(state, batch) {
    recordFills(batch);
    syncEntries(state);

    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: (BuyInput | SellInput)[] = [];

    // --- Exits first: take profit or forced exit on every held coin. ---
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (exiting.has(mint)) continue;
      const entry = entries.get(mint);
      if (entry === undefined) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const heldLongEnough = state.slot - entry.slot >= MAX_HOLD_SLOTS;
      if (!atTakeProfit(curve, entry) && !heldLongEnough) continue;
      const clientId = `s${++orderSeq}`;
      pendingSells.set(clientId, mint);
      exiting.add(mint);
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: clientId,
      });
    }

    // --- Entries: fresh 1 SOL breakouts, one 0.01 SOL buy each. ---
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const event of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (slots <= 0) break;
      if (event.event !== 'TradeEvent') continue;
      if (BigInt(event.real_quote_reserves) < TRIGGER_REAL_SOL) continue;
      const mint = event.mint;
      if (decided.has(mint) || entries.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (!crossedAt.has(mint)) crossedAt.set(mint, state.slot);
      if (state.slot - crossedAt.get(mint)! > CROSSING_FRESH_SLOTS) continue;
      if (state.maxBuyLamports(mint) < STAKE_LAMPORTS) continue;
      if (free < STAKE_LAMPORTS + tx) continue;
      const clientId = `b${++orderSeq}`;
      pendingBuys.set(clientId, mint);
      decided.add(mint);
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: STAKE_LAMPORTS,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: clientId,
      });
      free -= STAKE_LAMPORTS + tx;
      slots -= 1;
    }

    return orders;
  },

  onDone(state) {
    console.error(
      `done: cash=${state.cash} lamports ` +
        `positions=${state.positions.size} ` +
        `coins_entered=${decided.size} ` +
        `batches=${state.seq + 1}`,
    );
  },
});
