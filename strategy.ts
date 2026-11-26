// Second-wave breakout rider for the pump.fun bonding-curve replay.
//
// The opposite end of the lifecycle from a launch sniper. A launch sniper buys
// the first seconds of a coin's life, when the tape is mostly the creator's own
// cluster and the price can run 50% in the two slots of fill latency, so the
// fill lands on the top and the stop-loss eats the trade. This bot never buys
// a young coin at all: it waits until a coin has survived, built real reserves,
// and then breaks out to a fresh high on broad buying. Only coins with proven
// demand get money; everything else is ignored for free.
//
// Entry (one buy per coin, ever):
//   - age between minAge and maxAge slots since its CreateEvent (default
//     1200..6000: about 8 to 40 minutes old; the launch frenzy is over);
//   - real SOL reserves inside [minRealSol, maxRealSol] (default 5..60 SOL:
//     liquid enough to trade, far enough from graduation that a run still
//     has room, and not a dead curve);
//   - breakout: price now at least minRunup above the price `lookback` slots
//     ago (default +10% over 800 slots) AND within nearHigh of the highest
//     price seen over that window (a fresh high, not mid-range chop);
//   - flow: of the last `flowTrades` trades at least `minFlowBuys` are buys
//     and net bought SOL is at least `minNetFlowSol` (broad buying, not one
//     whale printing a green candle).
//   - stake is a fixed small size (default 0.10 SOL), capped at 1% of the
//     curve's real reserves, so one loser can never hurt the book.
//
// Exits (whole position, first trigger wins):
//   - take profit at +takeProfit on cost (default +30%);
//   - stop loss at -stopLoss on cost (default -10%);
//   - stale: no trade for staleSlots (default 400) -- a dead coin only
//     decays, exit while there is still a bid;
//   - max hold maxHoldSlots (default 1000) -- take the money or the lesson
//     and recycle the slot.
//   A trailing stop and a flow exit exist as knobs but ship disabled: the
//   parameter sweep showed both cost money on the dev window.
//
// Buys use a tight max_slippage_bps (default 500): a fill more than 5% worse
// than the decision-time price is refused for free, so a sudden spike in the
// two slots of latency cannot turn an entry into buying the top. Sells use
// 10000 bps: exits must execute.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration
// only over insertion-ordered maps fed by the batch stream, so the two graded
// executions produce byte-identical action logs.

import { LAMPORTS_PER_SOL, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since CreateEvent) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Lookback (slots) for the breakout: price now vs price then, and the window high. */
  lookback: number;
  /** Price now must be at least this far above the price `lookback` slots ago (fraction). */
  minRunup: number;
  /** Price now must be at least this share of the lookback window's high. */
  nearHigh: number;
  /** Recent trades the flow filter reads. */
  flowTrades: number;
  /** Of those, at least this many must be buys. */
  minFlowBuys: number;
  /** Net bought SOL over those trades must be at least this. */
  minNetFlowSol: number;
  /** SOL to put into one position (capped by 1% of real reserves). */
  stakeSol: number;
  /** Smallest buy worth paying the tx fee for. */
  minBuySol: number;
  /** Slippage allowed on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Take profit: sell when value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop loss: sell when value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** ...then exits on a fall of trailDrop from the best value (fraction). */
  trailDrop: number;
  /** Exit after holding this many slots regardless. */
  maxHoldSlots: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit when net sold SOL over the last `flowTrades` trades reaches this. */
  flowExitSol: number;
  /** Slots to wait after an exit before the same coin may be bought again (unused: one entry per coin). */
  cooldownSlots: number;
  /** Most new entries per reply. */
  maxEntriesPerBatch: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 1200,
  maxAge: 6000,
  minRealSol: 5,
  maxRealSol: 60,
  lookback: 800,
  minRunup: 0.1,
  nearHigh: 0.95,
  flowTrades: 12,
  minFlowBuys: 5,
  minNetFlowSol: 0.5,
  stakeSol: 0.1,
  minBuySol: 0.01,
  buySlipBps: 500,
  takeProfit: 0.3,
  stopLoss: 0.1,
  trailArm: 100, // disabled: the sweep showed a trailing stop cost money on this window
  trailDrop: 0.1,
  maxHoldSlots: 1000,
  staleSlots: 400,
  flowExitSol: 100, // disabled: the sweep showed a flow exit cost money on this window
  cooldownSlots: 300,
  maxEntriesPerBatch: 2,
};

const SOL = 1_000_000_000;

interface Sample {
  slot: number;
  price: number;
}

interface Trade {
  buy: boolean;
  sol: number;
}

interface Tape {
  created: number;
  /** Price samples (one per trade), pruned to the lookback window. */
  samples: Sample[];
  /** Most recent trades, oldest first, capped at params.flowTrades. */
  trades: Trade[];
  /** Slot of the most recent trade seen. */
  lastTradeSlot: number;
  /** True once a buy has been decided for this coin. */
  entered: boolean;
  /** Slot of the last exit (sell sent, or harness close). */
  lastExitSlot: number;
}

interface Held {
  peakRatio: number;
  entrySlot: number;
}

function priceOf(curve: { virtual_token_reserves: bigint; virtual_quote_reserves: bigint }): number {
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  return vq / vt;
}

export function createStrategy(p: Params): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const pendingSell = new Set<Pubkey>();
  const pendingBuy = new Set<Pubkey>();

  function tapeFor(mint: Pubkey, slot: number): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: slot, samples: [], trades: [], lastTradeSlot: slot, entered: false, lastExitSlot: -1 };
      tapes.set(mint, t);
    }
    return t;
  }

  /** Net bought SOL over the tape's recent trades (buys minus sells). */
  function netFlow(t: Tape): number {
    let net = 0;
    for (const tr of t.trades) net += tr.buy ? tr.sol : -tr.sol;
    return net;
  }

  function buyCount(t: Tape): number {
    let n = 0;
    for (const tr of t.trades) if (tr.buy) n += 1;
    return n;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const tx = state.txFeeLamports();

      // --- ingest fills: clear pending flags, record exits -----------------
      for (const f of batch.fills) {
        if (f.status !== 'filled' && f.status !== 'rejected' && f.status !== 'failed') continue;
        if (f.side === 'buy') {
          pendingBuy.delete(f.mint);
          if (f.status === 'filled') {
            const h = held.get(f.mint);
            if (h === undefined) held.set(f.mint, { peakRatio: 1, entrySlot: batch.slot });
          }
        } else {
          pendingSell.delete(f.mint);
          if (f.status === 'filled' || f.client_id.startsWith('_')) {
            const t = tapes.get(f.mint);
            if (t !== undefined) t.lastExitSlot = batch.slot;
            held.delete(f.mint);
          }
        }
      }
      // Harness closes (_complete/_flatten/_writeoff) arrive as fills too, but
      // catch any position that vanished without a fill we saw.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingBuy.has(mint)) {
          const t = tapes.get(mint);
          if (t !== undefined) t.lastExitSlot = batch.slot;
          held.delete(mint);
        }
      }

      // --- ingest events into per-coin tapes -------------------------------
      const pruneBefore = batch.slot - Math.max(p.lookback, p.maxHoldSlots, p.staleSlots) - 50;
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeFor(e.mint, e.slot);
          t.created = e.slot;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          if (price > 0) t.samples.push({ slot: e.slot, price });
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint, e.slot);
          const price = Number(e.virtual_sol_reserves) / Number(e.virtual_token_reserves);
          if (price > 0) t.samples.push({ slot: e.slot, price });
          t.trades.push({ buy: e.is_buy, sol: Number(e.sol_amount) / SOL });
          if (t.trades.length > p.flowTrades) t.trades.splice(0, t.trades.length - p.flowTrades);
          t.lastTradeSlot = e.slot;
          while (t.samples.length > 0 && t.samples[0].slot < pruneBefore) t.samples.shift();
        } else {
          // CompleteEvent: the curve is done; drop its tape so it is never re-entered.
          tapes.delete(e.mint);
        }
      }

      // --- exits ------------------------------------------------------------
      for (const [mint, pos] of state.positions) {
        if (pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = priceOf(curve);
        if (price <= 0) continue;
        const tokens = Number(pos.token_amount);
        const cost = Number(pos.cost_lamports);
        if (cost <= 0 || tokens <= 0) continue;
        const value = tokens * price;
        const ratio = value / cost;
        let h = held.get(mint);
        if (h === undefined) {
          h = { peakRatio: ratio, entrySlot: batch.slot };
          held.set(mint, h);
        }
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        const t = tapes.get(mint);
        const heldSlots = batch.slot - h.entrySlot;
        const stale = t !== undefined && batch.slot - t.lastTradeSlot >= p.staleSlots;
        const flowOut = t !== undefined && netFlow(t) <= -p.flowExitSol;
        const takeProfit = ratio >= 1 + p.takeProfit;
        const stopLoss = ratio <= 1 - p.stopLoss;
        const trailing = h.peakRatio >= 1 + p.trailArm && ratio <= h.peakRatio * (1 - p.trailDrop);
        const tooLong = heldSlots >= p.maxHoldSlots;
        if (takeProfit || stopLoss || trailing || flowOut || stale || tooLong) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          pendingSell.add(mint);
          if (t !== undefined) t.lastExitSlot = batch.slot;
          held.delete(mint);
        }
      }

      // --- entries ----------------------------------------------------------
      if (orders.length < state.hello.caps.max_orders_per_batch) {
        let free = state.freeCashLamports();
        let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
        let entries = 0;
        for (const [mint, t] of tapes) {
          if (entries >= p.maxEntriesPerBatch) break;
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (slots <= 0) break;
          if (t.entered || t.lastExitSlot >= 0) continue;
          if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const age = batch.slot - t.created;
          if (age < p.minAge || age > p.maxAge) continue;
          const realSol = Number(curve.real_quote_reserves) / SOL;
          if (realSol < p.minRealSol || realSol > p.maxRealSol) continue;
          // Breakout: the tape must span the whole lookback, price now up on
          // the price then, and sitting near the window high.
          if (t.samples.length < 2) continue;
          const oldest = t.samples[0];
          if (batch.slot - oldest.slot < p.lookback) continue;
          const priceNow = t.samples[t.samples.length - 1].price;
          if (priceNow <= 0 || oldest.price <= 0) continue;
          if (priceNow / oldest.price - 1 < p.minRunup) continue;
          let high = 0;
          for (const s of t.samples) if (s.price > high) high = s.price;
          if (priceNow < p.nearHigh * high) continue;
          // Flow: broad recent buying, not one whale.
          if (t.trades.length < p.flowTrades) continue;
          if (buyCount(t) < p.minFlowBuys) continue;
          if (netFlow(t) < p.minNetFlowSol) continue;
          // Size: fixed stake, capped at 1% of real reserves, never below the minimum.
          const cap = state.maxBuyLamports(mint);
          const stake = BigInt(Math.round(p.stakeSol * SOL));
          let amount = stake < cap ? stake : cap;
          const minBuy = BigInt(Math.round(p.minBuySol * SOL));
          if (amount < minBuy) continue;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
          pendingBuy.add(mint);
          t.entered = true;
          free -= amount + tx;
          slots -= 1;
          entries += 1;
        }
      }

      return orders;
    },
  };
}
