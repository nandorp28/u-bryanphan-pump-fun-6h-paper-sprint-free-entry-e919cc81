# SecondWave Graduation Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/nandorp28/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/nandorp28/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for make.fun's `pumpfun-replay`
template (`agent-fun/replay/v2`): newline JSON on stdin/stdout, one
reply of orders per batch, echoing the batch seq. No network, no
randomness, no clock — decisions depend only on batch data, so two
executions produce byte-identical action logs.

## Strategy

A forward-return study of the published dev window showed plain
momentum/threshold entries bleed after fees. Two pockets had positive
mean forward return and are the only signal entries, at most once per
mint ever:

- **Graduation run** — real reserves cross 55 SOL with at least 10 SOL
  of net buy flow in the last 100 slots. Exit: take profit +38%, stop
  loss −32%, trailing stop (arm +18%, gap 12pp), max hold 2,500 slots.
- **Second wave** — ran to at least 10 SOL real, dipped to at most
  6 SOL, then reclaims 10 SOL. Exit: take profit +35%, stop loss
  −20%, trailing stop (arm +20%, gap 12pp), max hold 4,000 slots.

Sizing is a single buy at the 1%-of-real-reserves order cap (×0.98
safety), plus at most one dip-add at or below the entry decision
price (never below 80% of it). A blocked signal may retry for 200
slots while the move stays intact; a buy rejected because the coin
graduated (`token_complete`) is never retried. Small filler round
trips (0.014 SOL) on liquid coins, paced by elapsed slots, keep the
≥20-coin / ≥0.01 SOL round-trip guardrail met even in a quiet 6h
final window. Sell slippage is wide (5,000 bps) so exits fill; buy
slippage is 900 bps.

## Dev backtest

`grade-local --driver process` on the published dev window:

- Net PnL **+1.316966378 SOL** (+13.17%), 90% interval
  −0.402..+3.020 SOL
- 237 fills over 80 coins, 86 round trips, win rate 51.2%,
  max drawdown 0.0556
- At 2x fees: +0.636 SOL; top-3 coins 28% of gains (+0.31 SOL
  without them)
- Guardrails met; 4 rejected, 10 failed; L1 regrade reproduced the
  action log byte for byte

Dev is one frozen sample; the final is an unseen 6h window starting
at the deadline. Positive dev PnL is qualification/behaviour evidence
only, never a final promise. The 55 SOL graduation threshold is a
sharp peak — overfit risk, mitigated only by it also being the prior
simulation optimum.

## Run

`main.ts` runs on Node 22.18+ as-is (the grader runs Node 22.23.4):

```sh
node main.ts
```

It reads harness messages (`hello`, `batch`, `done`) from stdin and
writes one `reply` line per batch to stdout. That is its only output;
it writes nothing to disk.

## License

MIT — see `LICENSE`.
