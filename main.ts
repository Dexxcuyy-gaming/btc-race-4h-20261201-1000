// Four-hour BTC scalp bot for the make.fun btc-race-4h-20261201-1000 race.
// Long only, on one-minute CBBTC/USDC bars, through the kit's bars shim.
// The idea is plain: ride a short trend, add to it as it confirms, peel
// off as it stretches, and get out whole when it turns or fades.
//   fast EMA(12) over slow EMA(80) plus a 30-bar momentum check opens;
//   each further +10 bps above the entry adds another eighth, to 8/8;
//   each +40 bps above the entry sells an eighth, to 7/8 sold;
//   a fast/slow cross down or a 3% pullback from the peak closes all;
//   after a close-out the bot sits out 15 bars, so a choppy patch cannot
//   make it buy back in on the very next wiggle.
// Every order is at least $100, slippage is capped at 200 bps, and the
// bot is pure arithmetic on closes: no clock, no environment, no chance.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_SPAN = 12;
const SLOW_SPAN = 80;
const LOOKBACK = 30;
const SLIPPAGE_BPS = 200;
const MIN_NOTIONAL = 100_000_000n; // $100, in USDC raw units (6 decimals)
const SCALE = 10_000_000n; // 10^(qty_scale + price_scale - quote_scale): turns a USDC notional into CBBTC raw units at a given close

// --- strategy state: everything here comes from closes and fills only ---
const closes: number[] = [];
let fast: number | null = null;
let slow: number | null = null;
let entryClose: number | null = null; // close the current position was opened at
let peakClose = 0; // highest close since the entry
let bought = 0; // eighths bought since entry (the entry itself counts as the first)
let sold = 0; // eighths sold by scaling out since entry
let exitSent = false; // a close-all sell is decided but not yet filled
let coolUntil = 0; // bar index before which a new entry is refused (after a stop-out)
const pending = new Map<string, { kind: 'entry' | 'in' | 'out' | 'exit'; close: number }>();
let nextOrder = 1;

function mean(xs: readonly number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

function freshId(): string {
  const id = `t${nextOrder}`;
  nextOrder += 1;
  return id;
}

// How many CBBTC raw units a spend of `notional` USDC raw buys at `price`.
function qtyFor(notional: bigint, price: bigint): bigint {
  return (notional * SCALE) / price;
}

function heldQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

// Fold this batch's fills into our tranche counts before deciding anything.
// A fill is the only thing that proves an order landed; a rejection changes nothing.
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const order = pending.get(fill.client_id);
    if (order === undefined) continue;
    pending.delete(fill.client_id);
    if (fill.status !== 'filled') {
      if (order.kind === 'exit') exitSent = false;
      continue;
    }
    if (order.kind === 'entry') {
      entryClose = order.close;
      peakClose = order.close;
      bought = 1;
      sold = 0;
    } else if (order.kind === 'in') {
      bought += 1;
    } else if (order.kind === 'out') {
      sold += 1;
    } else {
      exitSent = false;
      entryClose = null;
      peakClose = 0;
      bought = 0;
      sold = 0;
      coolUntil = closes.length + 15; // sit out the next 15 bars after a stop-out
    }
  }
}

// One decision per bar, in priority order: exit, peel off, add on, enter.
// A bar that triggers nothing sends no order.
function decide(state: BarsState, batch: Batch) {
  applyFills(batch);
  const close = state.close(SYMBOL);
  if (close === null) return [];
  const c = Number(close);
  closes.push(c);
  // Seed each average from its first span of closes, then roll it forward.
  if (closes.length === FAST_SPAN) fast = mean(closes);
  else if (fast !== null) fast += (2 / (FAST_SPAN + 1)) * (c - fast);
  if (closes.length === SLOW_SPAN) slow = mean(closes);
  else if (slow !== null) slow += (2 / (SLOW_SPAN + 1)) * (c - slow);
  // Warm-up bars build history only; the averages are not ready yet either.
  if (state.warmingUp || fast === null || slow === null) return [];
  const held = heldQty(state);
  // Our notes say we hold, but the account says we don't: drop the notes.
  if (entryClose !== null && held === 0n) {
    entryClose = null;
    peakClose = 0;
    bought = 0;
    sold = 0;
  }
  if (entryClose !== null) {
    if (c > peakClose) peakClose = c;
    // Out whole: the fast average fell under the slow one, or the price
    // pulled back 3% from the best close since we entered.
    if (fast < slow || c < peakClose * 0.97) {
      if (exitSent) return [];
      const id = freshId();
      pending.set(id, { kind: 'exit', close: c });
      exitSent = true;
      return [{ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: SLIPPAGE_BPS, client_id: id }];
    }
    // Add on: one more eighth for each 10 bps above the entry, to 8/8.
    // Every level the close has newly cleared fires at once, so a fast
    // rise gets the bot fully invested instead of one eighth a bar.
    const inSteps = Math.floor(((c / entryClose - 1) * 10000) / 10);
    const freshIns = Math.min(inSteps - (bought - 1), 8 - bought);
    if (freshIns > 0) {
      const orders: { side: 'buy'; symbol: string; notional_quote_units: bigint; max_slippage_bps: number; client_id: string }[] = [];
      let cash = state.cash;
      let room = state.weightRoom(SYMBOL);
      for (let i = 0; i < freshIns; i++) {
        let notional = state.equity / 8n;
        if (notional > cash) notional = cash;
        if (notional > room) notional = room;
        if (notional < MIN_NOTIONAL) break;
        const id = freshId();
        pending.set(id, { kind: 'in', close: c });
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS, client_id: id });
        cash -= notional;
        room -= notional;
      }
      if (orders.length > 0) return orders;
    }
    // Peel off: one eighth of equity for each 40 bps above the entry, to 7/8.
    // Every level newly cleared fires at once.
    const outSteps = Math.floor(((c / entryClose - 1) * 10000) / 40);
    const freshOuts = Math.min(outSteps - sold, 7 - sold);
    if (freshOuts > 0) {
      const orders: { side: 'sell'; symbol: string; qty: bigint; max_slippage_bps: number; client_id: string }[] = [];
      let remaining = held;
      for (let i = 0; i < freshOuts; i++) {
        let sellQty = qtyFor(state.equity / 8n, close);
        if (sellQty > remaining) sellQty = remaining;
        const worth = state.value(SYMBOL, sellQty, close);
        if (sellQty <= 0n || (worth < MIN_NOTIONAL && sellQty !== remaining)) break;
        const id = freshId();
        pending.set(id, { kind: 'out', close: c });
        orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: SLIPPAGE_BPS, client_id: id });
        remaining -= sellQty;
        if (remaining <= 0n) break;
      }
      if (orders.length > 0) return orders;
    }
    return [];
  }
  // Flat: open when the fast average sits above the slow one and the close
  // sits above where it closed 30 bars ago. No entry while the stop-out
  // cooldown is still running.
  if (closes.length >= coolUntil && fast > slow && closes.length > LOOKBACK && c > closes[closes.length - 1 - LOOKBACK]) {
    let notional = state.equity / 8n;
    if (notional > state.cash) notional = state.cash;
    const room = state.weightRoom(SYMBOL);
    if (notional > room) notional = room;
    if (notional >= MIN_NOTIONAL) {
      const id = freshId();
      pending.set(id, { kind: 'entry', close: c });
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS, client_id: id }];
    }
  }
  return [];
}

await runBars({ onBatch: decide });
