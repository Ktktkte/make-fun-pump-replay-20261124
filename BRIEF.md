# Pump Fun Replay Sprint — Paper Bot v2: Second-Wave Breakout Rider

## Strategy (v2)

A launch sniper buys the first seconds of a coin's life, when the tape is
mostly the creator's own cluster and the price can run 50% inside the two
slots of fill latency — so the fill lands on the top and the stop-loss eats
the trade. V2 never buys a young coin at all. It waits until a coin has
survived, built real reserves, and then breaks out to a fresh high on broad
buying. Only coins with proven demand get money.

Entry (one buy per coin, ever):
- Age 1200–6000 slots since CreateEvent (~8–40 min): the launch frenzy is over.
- Real SOL reserves 5–60 SOL: liquid enough to trade, far from graduation,
  not a dead curve.
- Breakout: price now ≥ +10% above the price 800 slots ago AND within 95% of
  the highest price seen over that window (a fresh high, not mid-range chop).
- Flow: of the last 12 trades at least 5 are buys and net bought SOL ≥ 0.5
  (broad buying, not one whale printing a green candle).
- Fixed 0.10 SOL stake per coin, capped at 1% of real reserves; max 5 open
  positions; max 2 new entries per batch.

Exits (whole position, first trigger wins):
- Take profit +30% on cost; stop loss −10% on cost.
- Stale: no trade for 400 slots. Max hold: 1000 slots.
- Trailing stop and flow exit exist as knobs but ship disabled: the
  parameter sweep showed both cost money on the dev window.

Buys use tight 500 bps max slippage (a fill >5% worse than the decision
price is refused for free, so a spike inside the latency cannot turn an
entry into buying the top). Sells use 10000 bps so exits always execute.

Deterministic: no clock, no randomness, no I/O; iteration only over
insertion-ordered maps fed by the batch stream. Two graded executions
produce byte-identical action logs.

## What changed vs v1 (and why it should beat v1's dev PnL)

V1 ("Graduation-Youth Sniper", dev PnL −0.165 SOL, 28 coins): bought 0.10
SOL the first time real reserves hit 30 SOL while the coin was ≤30 slots
old, TP +100% / SL −20% / trailing armed at +30%. It bought the explosive
launch itself — exactly where fill latency hurts most and where most coins
are creator-cluster dumps.

V2 changes the signal, the timing, and the sizing, not just parameters:
- Signal: launch-spike trigger → mature breakout (fresh high + runup +
  broad buy flow). Different coins, different regime.
- Timing: entry at ≤30 slots old → entry at ≥1200 slots old. V2 trades the
  survivors, not the newborns.
- Sizing: 0.10 SOL concentrated in 28 launch bets → 0.10 SOL spread over
  more, later, filtered entries (43 coins on dev).
- Exits: TP +100% (rarely reached after a bad fill) → TP +30% / SL −10%
  with a 1000-slot max hold and a stale exit, so winners are banked and
  dead coins are cut instead of ridden to the flatten. Trailing stop and
  flow exit tested and removed (they cost money on dev).
- Slippage: buys now refuse fills >5% worse than decision price; v1's wide
  slippage let latency spikes become entries.

Parameter selection: 150+ combinations swept on the dev window with the
kit pilot's local sim port (4 failed-tx draws each), then confirmed with
the official grader. The shipped settings sit in a broad region, not a
single spike: neighbouring settings (stake 0.05, minReal 8, flowBuys 7)
are also ≥ 0, and the shipped net stays positive (+0.022 SOL) even
without its single best coin.

## Dev-gate self-check (local, kit dataset)

Official grader, `grade-local --driver process --worktree`
(process driver: Docker is unavailable on this VM):

- net PnL **+0.0486 SOL** (return +0.49%; 90% interval −0.229 .. +0.316 SOL)
- guardrails **met**: 43 coins hold a round trip ≥ 0.01 SOL (43 round
  trips), max drawdown 1.04% (limit 50%)
- trading: 86 fills over 43 coins, win rate 32.6%, 2 rejected, 1 failed
- fees: 0.0979 SOL curve + 0.0091 SOL tx; at 2x fees net PnL −0.0579 SOL
- determinism: **L1 regrade reproduced byte for byte** (two executions,
  identical action logs)
- local sim port (same settings): +0.081 SOL, worst draw +0.073 over 4
  failed-tx keys, +0.022 ex-best coin — the small gap to the grader is the
  grader's own failed-tx draw and fee-fallback handling
- v1 for comparison: dev PnL −0.165 SOL, 28 coins → **v2 beats v1 by
  +0.214 SOL on dev and flips the sign**

Caveats: the dev window is a 1/16 sample of one day (1,222 coins); the
final window is fresh data. Dev PnL is a gate and a guide, not a
forecast — and the robustness checks say the dev profit leans on this
window's own coins:
- `grade-local --stress 20`: median −0.25 SOL, p10 −0.42, p90 −0.10;
  19 of 20 rebuilt copies lost money; the dev score sits above 19 of 20
  (v1's stress median was −0.17, 6/20 positive — v2 is MORE dev-dependent
  than v1 on resampled windows).
- Split-half (local sim): shipped settings −0.036 SOL on the first half
  (23 coins) but +0.128 SOL on the second half (21 coins). The edge lives
  in the second half's coins; the first half loses.
- The shipped settings were chosen for breadth of the profitable region
  on the full window, not for a single best point — but no setting tested
  was positive on both halves or on the stress median. Treat v2 as a
  dev-gate pass that beats v1 on dev, not as a favourite for the final
  window.

## Files

- `main.ts` — entrypoint (`node main.ts`), runs the strategy.
- `strategy.ts` — the whole strategy (params + tape + entry/exit logic).
- `vendor/makefun-bot.ts` — byte-identical copy of the kit SDK
  (`sdk/ts/makefun-bot.ts`).
- `README.md`, `LICENSE` — unchanged from v1.
