// Breakout Rider — a trend-following bot for tokenized stocks (agent-fun/bars-replay/v1).
//
// Idea, in my own words: each of the four xStocks drifts sideways most minutes
// and then jumps in a burst. A round trip costs roughly 42 bps in fees, slippage
// and pool impact, so the bot only buys when a burst is already under way and
// big enough to pay for itself: the fast EMA sits above the slow EMA and the
// last 15 minutes have risen at least 35 bps and the last 60 minutes at
// least 50 bps, so the move is a sustained burst rather than a one-minute
// spike. The symbol's recent
// minute-to-minute wiggle (60-bar mean absolute move) must also clear a small
// floor so dead flat symbols are left alone. Once in, the bot rides the move with a 120 bps trailing stop below the best close seen since entry,
// banks a quarter of the position at each of +70, +130 and +200 bps, and the
// remaining quarter at a 250 bps take-profit, or gets out when the hold gets
// too old. After any exit the symbol rests for a
// cooldown before it can be bought again, so one choppy stretch cannot fire
// trade after trade. Position size is 35% of equity per symbol (never near
// the 50% cap), sized from equity so it scales as the account grows or shrinks.
//
// Everything here is deterministic: no clock, no environment, no Math.random.
// All state comes from the bars the harness sends.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Done, OrderInput } from './vendor/makefun-bars.ts';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';

// ---------------------------------------------------------------- parameters
const FAST_SPAN = 5; // fast EMA span (minutes)
const SLOW_SPAN = 15; // slow EMA span (minutes)
const MIN_HISTORY = 40; // bars of history before any trade
const ENTRY_RET_BPS = 35; // 15-minute rise needed to enter (bps)
const ENTRY_RET60_BPS = 50; // 60-minute rise needed to enter (bps): a sustained move, not a spike
const ENTRY_ATR_MIN_BPS = 15; // 60-bar mean |1-min move| floor, in 0.1 bps units (1.5 bps)
const SCALE_LADDER: ReadonlyArray<readonly [number, number]> = [
  [70, 2500], // bank 25% of the position at +70 bps
  [130, 3300], // bank a third of what is left at +130 bps
  [200, 5000], // bank half of what is left at +200 bps
]; // each rung banks about a quarter of the original position; a quarter rides on
const TRAIL_BPS = 120; // trailing stop below the peak close since entry (bps)
const TAKE_PROFIT_BPS = 250; // bank the gain at this rise over the entry close (bps)
const MAX_HOLD_BARS = 360; // give up on a stale position after this many bars
const COOLDOWN_BARS = 5; // bars a symbol rests after an exit
const SIZE_BPS = 3500; // buy size as a share of equity (35%)
const MIN_BUY_USDC = 10; // never open a position smaller than this (USDC)
const BUY_SLIPPAGE_BPS = 150; // room for the fill to land above the latest close
const SELL_SLIPPAGE_BPS = 300; // room for the fill to land below the latest close
const NO_ENTRY_AFTER = 1380; // stop opening new trades in the last hour of the window
const RET_WINDOW = 15; // minutes for the entry momentum read
const ATR_WINDOW = 60; // minutes for the volatility read

const BPS = 10000;
const USDC_UNIT = 1_000_000n; // quote units per USDC

// ---------------------------------------------------------------- per-symbol state
interface SymState {
  closes: number[]; // raw close values as floats (ratios are what matter)
  emaFast: number;
  emaSlow: number;
  absMoves: number[]; // last ATR_WINDOW absolute 1-min moves, in 0.1 bps
  absSum: number; // running sum of absMoves
  entryClose: number; // close at the bar the buy was decided on (0 = not holding)
  peakClose: number; // best close seen since entry
  entrySeq: number; // seq of the bar the buy was decided on
  buySeq: number; // seq of the latest buy sent for this symbol (-1 = none)
  cooldownUntil: number; // seq before which this symbol may not be re-entered
  tpBps: number; // this position's take-profit (bps over entry close)
  trailBps: number; // this position's trailing stop (bps below peak close)
  maxHold: number; // this position's maximum hold (bars)
  scaledOut: number; // how many scale-out steps already taken (0, 1, 2)
}

function newSym(): SymState {
  return {
    closes: [],
    emaFast: 0,
    emaSlow: 0,
    absMoves: [],
    absSum: 0,
    entryClose: 0,
    peakClose: 0,
    entrySeq: -1,
    buySeq: -1,
    cooldownUntil: -1,
    tpBps: TAKE_PROFIT_BPS,
    trailBps: TRAIL_BPS,
    maxHold: MAX_HOLD_BARS,
    scaledOut: 0,
  };
}

const syms = new Map<string, SymState>();
let trades = 0;
let feesPaid = 0n;
let finalEquity = 0n;
let startEquity = 0n;

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = newSym();
    syms.set(symbol, s);
  }
  return s;
}

function emaAlpha(span: number): number {
  return 2 / (span + 1);
}

// Fold one bar into a symbol's history. All values are raw price units; only
// ratios are used, so the scale never matters.
function noteBar(s: SymState, close: number): void {
  const prev = s.closes.length > 0 ? s.closes[s.closes.length - 1] : close;
  if (s.closes.length === 0) {
    s.emaFast = close;
    s.emaSlow = close;
  } else {
    const aF = emaAlpha(FAST_SPAN);
    const aS = emaAlpha(SLOW_SPAN);
    s.emaFast = aF * close + (1 - aF) * s.emaFast;
    s.emaSlow = aS * close + (1 - aS) * s.emaSlow;
    // Absolute 1-minute move in 0.1 bps units (integers keep it exact).
    const move = Math.round((Math.abs(Math.log(close / prev)) * BPS) * 10);
    s.absMoves.push(move);
    s.absSum += move;
    if (s.absMoves.length > ATR_WINDOW) s.absSum -= s.absMoves.shift()!;
  }
  s.closes.push(close);
  if (s.closes.length > 400) s.closes.shift();
}

function atrBps10(s: SymState): number {
  if (s.absMoves.length === 0) return 0;
  return s.absSum / s.absMoves.length;
}

function retBps(s: SymState, window: number): number {
  const n = s.closes.length;
  if (n <= window) return 0;
  const now = s.closes[n - 1];
  const then = s.closes[n - 1 - window];
  return ((now / then - 1) * BPS);
}

// ---------------------------------------------------------------- the strategy
function decide(state: BarsState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  if (state.warmingUp) return orders;
  const tradeSeq = state.seq - state.warmupBars;

  // Count fills from the previous batch (for the summary only).
  for (const f of batch.fills) {
    if (f.status === 'filled') {
      trades += 1;
      feesPaid += BigInt(f.fee_quote_units);
    }
  }

  // Fresh closes first.
  const fresh = new Set<string>();
  for (const b of batch.bars) {
    const s = symState(b.symbol);
    noteBar(s, Number(b.c));
    fresh.add(b.symbol);
  }

  // Drop stale entry tracking for symbols whose buy never filled (rejected).
  for (const [symbol, s] of syms) {
    if (!state.positions.has(symbol) && s.entryClose > 0 && s.buySeq >= 0 && state.seq > s.buySeq + 1) {
      s.entryClose = 0;
      s.peakClose = 0;
      s.entrySeq = -1;
    }
  }

  // Exits first: a symbol we hold gets one decision per batch.
  for (const [symbol, pos] of state.positions) {
    const s = syms.get(symbol);
    if (s === undefined) continue;
    const close = state.close(symbol);
    if (close === null) continue;
    const c = Number(close);
    if (s.entryClose > 0) {
      if (c > s.peakClose) s.peakClose = c;
      const downFromPeak = ((s.peakClose - c) / s.peakClose) * BPS;
      const upFromEntry = ((c - s.entryClose) / s.entryClose) * BPS;
      const heldTooLong = s.entrySeq >= 0 && state.seq - s.entrySeq >= s.maxHold;
      if (downFromPeak >= s.trailBps || upFromEntry >= s.tpBps || heldTooLong) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        s.cooldownUntil = state.seq + COOLDOWN_BARS;
        s.entryClose = 0;
        s.peakClose = 0;
        s.entrySeq = -1;
        s.scaledOut = 0;
      } else if (s.scaledOut < SCALE_LADDER.length && upFromEntry >= SCALE_LADDER[s.scaledOut]![0]) {
        // Bank the next rung of the ladder and let the rest ride.
        const pct = SCALE_LADDER[s.scaledOut]![1];
        const partQty = ((BigInt(pos.qty) * BigInt(pct)) / 10000n).toString();
        orders.push({ side: 'sell', symbol, qty: partQty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        s.scaledOut += 1;
      }
    }
  }

  // Entries: only on a fresh bar, only with enough history, only early enough.
  if (tradeSeq < MIN_HISTORY || tradeSeq >= NO_ENTRY_AFTER) return orders;
  let budget = state.cash;
  const minBuy = MIN_BUY_USDC * Number(USDC_UNIT);
  for (const symbol of fresh) {
    if (state.positions.has(symbol)) continue;
    const s = syms.get(symbol)!;
    if (state.seq < s.cooldownUntil) continue;
    if (s.closes.length < MIN_HISTORY) continue;
    if (s.emaFast <= s.emaSlow) continue;
    if (retBps(s, RET_WINDOW) < ENTRY_RET_BPS) continue;
    if (retBps(s, 60) < ENTRY_RET60_BPS) continue;
    if (atrBps10(s) < ENTRY_ATR_MIN_BPS) continue;
    let notional = (state.equity * BigInt(SIZE_BPS)) / BigInt(BPS);
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > budget) notional = budget;
    if (notional < BigInt(minBuy)) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
    budget -= notional;
    const close = state.close(symbol);
    if (close !== null) {
      s.entryClose = Number(close);
      s.peakClose = Number(close);
      s.entrySeq = state.seq;
      s.buySeq = state.seq;
      s.tpBps = TAKE_PROFIT_BPS;
      s.trailBps = TRAIL_BPS;
      s.maxHold = MAX_HOLD_BARS;
      s.scaledOut = 0;
    }
  }
  return orders;
}

// ---------------------------------------------------------------- run
await runBars({
  onHello(state) {
    startEquity = state.equity;
    finalEquity = state.equity;
  },
  onBatch(state, batch) {
    return decide(state, batch);
  },
  onDone(state, _done: Done) {
    finalEquity = state.equity;
    const outDir = process.env.MAKEFUN_OUTPUT_DIR;
    if (outDir === undefined || outDir === '') return;
    try {
      mkdirSync(outDir, { recursive: true });
      const summary = {
        bot: 'breakout-rider',
        final_equity_quote_units: finalEquity.toString(),
        start_equity_quote_units: startEquity.toString(),
        net_pnl_quote_units: (finalEquity - startEquity).toString(),
        trades,
        fees_quote_units: feesPaid.toString(),
      };
      const file = `${outDir}/result.json`;
      writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
      try {
        chmodSync(file, 0o644);
      } catch {
        // File permissions are best-effort only; never fail the run over them.
      }
    } catch {
      // The summary is informational only; never fail the run over it.
    }
  },
});
