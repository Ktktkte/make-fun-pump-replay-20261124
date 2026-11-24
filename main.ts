// Pump.fun Replay Sprint — paper trading bot (agent-fun/replay/v2).
//
// Strategy v2: "Graduation-Youth Sniper". On the dev window, coins whose
// real SOL reserves cross 30 SOL within 30 slots of creation are explosive
// launches: 30 of 56 complete, completers' median price at completion is
// 2.27x the crossing price and they almost never dip -20% below it, while
// slow grinders (age > 30 slots at crossing) crash to a median 0.25x. So
// this bot buys 0.10 SOL the first time a coin's real reserves reach
// 30 SOL *and* the coin is at most 30 slots old, then exits on +100%
// take-profit, -20% stop-loss, or a trailing stop armed at +30% peak
// (sell on -15% from peak). No time stop: hold to completion; the harness
// force-closes positions on CompleteEvent / end-of-data. One round trip
// per coin, at most 5 open positions. Fully deterministic: no clock, no
// randomness, every decision comes from the hello/batch stream.
//
// Dev-window backtests (offline Python sim of the same fill rules):
//   * v2 (this file): -0.158 SOL, 29 trades, win rate 31% (split-half
//     +0.156 / -0.214 — high variance, best lottery ticket for the final
//     window; a prize needs net PnL > 0 on the unseen 24h window).
//   * Rejected v1 — momentum sniper (buy +8% vs first-seen, real>=2 SOL,
//     TP +30% / SL -15% / trail +15%/-12%, 400-slot time stop): grade-local
//     -0.780 SOL, 572 round trips, win rate 20.6%.
//   * Rejected — unfiltered graduation (buy at real>=30 at any age,
//     TP +35% / SL -20%): backtest -1.200 SOL, 79 trades; slow grinders
//     crash to a median 0.25x and single-trade gap-downs of -70..-80%
//     defeat the stop-loss.
//   * Rejected — early sniper (buy 0.01 SOL at +3% vs first-seen,
//     TP +15% / SL -8%, 150-slot hold): backtest -0.386 SOL, 642 trades;
//     fees alone are ~0.30 SOL and per-trade EV is -6%.
//   * Rejected — combined v2 + sniper guardrail filler: backtest
//     -0.667 SOL; the sniper lane drags the total down and is dropped.
//     The v2 lane alone trades 29 coins on dev, above the 20-coin
//     guardrail; the final window (Fri-Sat) should have at least as many
//     launches as the dev window (Mon-Tue, 56 youth-crossers).

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

// ---------------------------------------------------------------- tuning
const BUY_LAMPORTS = 100_000_000n; // 0.10 SOL per entry
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL: guardrail round-trip floor
const ENTRY_REAL_SOL = 30_000_000_000n; // real reserves >= 30 SOL to enter
const MAX_ENTRY_AGE_SLOTS = 30; // only coins this young (explosive launches)
const TAKE_PROFIT = 2.0; // sell at +100% over entry cost
const STOP_LOSS = 0.8; // sell at -20% under entry cost
const TRAIL_ARM = 1.3; // arm the trailing stop once +30% in profit
const TRAIL_DROP = 0.85; // sell at -15% from the peak since entry
const BUY_SLIPPAGE_BPS = 1000; // 10%: the surge may run past the trigger
const SELL_SLIPPAGE_BPS = 1000; // 10%: getting out matters more than price

// ---------------------------------------------------------------- per-coin memory
interface FirstSeen {
  price: number;
  slot: number;
}

interface Holding {
  entryPrice: number; // lamports per token, from cost / tokens (fees included)
  peakPrice: number; // best price seen since the position opened
  entrySlot: number; // batch slot where the position first appeared
}

const firstSeen = new Map<string, FirstSeen>();
const traded = new Set<string>(); // mints whose buy already filled: one trip each
const holdings = new Map<string, Holding>();

function priceOf(curve: {
  virtual_quote_reserves: bigint;
  virtual_token_reserves: bigint;
}): number {
  const tokens = Number(curve.virtual_token_reserves);
  if (tokens <= 0) return 0;
  return Number(curve.virtual_quote_reserves) / tokens;
}

function hasPending(
  state: BotState,
  mint: string,
  side: "buy" | "sell",
): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

async function onBatch(state: BotState, batch: Batch): Promise<OrderInput[]> {
  const orders: OrderInput[] = [];
  const slot = batch.slot;

  // Remember every mint's first-seen price and slot: the age every entry
  // decision is measured against. A coin created before the replay window
  // is first seen at its first trade in the window.
  for (const e of batch.events) {
    if (firstSeen.has(e.mint)) continue;
    if (e.event === "CreateEvent" || e.event === "TradeEvent") {
      firstSeen.set(e.mint, {
        price:
          Number(e.virtual_sol_reserves) /
          Number(e.virtual_token_reserves),
        slot: e.slot,
      });
    }
  }

  // A filled buy closes the coin for the rest of the run: one round trip
  // per coin, so the 5 position slots recycle to fresh launches.
  for (const f of batch.fills) {
    if (f.side === "buy" && f.status === "filled") traded.add(f.mint);
  }

  // Sync the holdings book with the account the harness reports. The
  // harness force-closes positions on CompleteEvent / end-of-data, which
  // shows up here as the position disappearing.
  for (const mint of [...holdings.keys()]) {
    if (!state.positions.has(mint)) holdings.delete(mint);
  }
  for (const [mint, pos] of state.positions) {
    if (holdings.has(mint)) continue;
    const tokens = Number(pos.token_amount);
    const cost = Number(pos.cost_lamports);
    if (tokens <= 0 || cost <= 0) continue;
    // Peak starts at the fill price (entryPrice), exactly like the
    // backtest: the trailing stop must arm on gains made after the fill,
    // not on a move that happened between fill and first observation.
    holdings.set(mint, {
      entryPrice: cost / tokens,
      peakPrice: cost / tokens,
      entrySlot: slot,
    });
  }

  // Exits first: take-profit, stop-loss, trailing stop. No time stop —
  // a youth launcher that is still alive is still a candidate to complete.
  for (const [mint, pos] of state.positions) {
    const info = holdings.get(mint);
    if (info === undefined) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (hasPending(state, mint, "sell")) continue;
    const price = priceOf(curve);
    if (price <= 0) continue;
    if (price > info.peakPrice) info.peakPrice = price;
    const gain = price / info.entryPrice;
    const peakGain = info.peakPrice / info.entryPrice;
    const takeProfit = gain >= TAKE_PROFIT;
    const stopLoss = gain <= STOP_LOSS;
    const trailing =
      peakGain >= TRAIL_ARM && price <= info.peakPrice * TRAIL_DROP;
    if (takeProfit || stopLoss || trailing) {
      orders.push({
        side: "sell",
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }

  // Entries: only coins that moved in this batch, only while a position
  // slot is free, only explosive launches (real >= 30 SOL, age <= 30).
  const maxPositions = state.hello.caps.max_open_positions;
  if (state.committedPositionCount() < maxPositions) {
    const seenThisBatch = new Set<string>();
    let plannedSpend = 0n;
    let buysPlanned = 0;
    const txFee = state.txFeeLamports();
    for (const e of batch.events) {
      // Stop once every position slot is spoken for by a planned buy.
      if (state.committedPositionCount() + buysPlanned >= maxPositions) break;
      if (seenThisBatch.has(e.mint)) continue;
      seenThisBatch.add(e.mint);
      const mint = e.mint;
      if (traded.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      if (hasPending(state, mint, "buy")) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const seen = firstSeen.get(mint);
      if (seen === undefined) continue;
      if (slot - seen.slot > MAX_ENTRY_AGE_SLOTS) continue;
      if (curve.real_quote_reserves < ENTRY_REAL_SOL) continue;
      const price = priceOf(curve);
      if (price <= 0 || seen.price <= 0) continue;
      const cap = state.maxBuyLamports(mint);
      const size = BUY_LAMPORTS < cap ? BUY_LAMPORTS : cap;
      if (size < MIN_BUY_LAMPORTS) continue;
      if (state.freeCashLamports() - plannedSpend < size + txFee) continue;
      plannedSpend += size + txFee;
      buysPlanned += 1;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: size,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }

  return orders;
}

await runBot({ onBatch });
