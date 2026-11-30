# Early Flow Rider — Solana Memecoin Paper-Trading Bot

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/bexjeh/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/bexjeh/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for the make.fun "$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot" bounty. It trades 10 SOL of paper money on a replay of pump.fun bonding-curve data; nothing is traded for real. Places go by net PnL in SOL, and the prize needs a net PnL above holding cash.

## Strategy — Early Flow Rider

Measured on the kit's frozen 24-hour dev window (1,222 coins, 128,058 events) before writing a line of strategy code:

- Most coins die: the median coin's max multiple from launch is 1.24x and it ends at 1.00x. Only 6.5% ever reach 5x. Buying every launch loses money at every take-profit / stop-loss / hold combination tried.
- Early breadth predicts, and the signal is non-monotonic: coins with 6–7 distinct non-creator buyers in their first 10 slots reach 5x 21.6% of the time and complete 14.7% (vs 1.1% / 1.1% for 0–1 buyers); 11+ buyers reach 5x 20.0% and 2x 77.1%, but the 8–10 bucket dips to 9.5%. The gate is therefore strict (15 buyers, at least 1 SOL net inflow, at least 3 SOL real reserve, age at most 5 slots) and trades few, high-quality coins.
- Completing coins are worth exactly 14.7x their create price and rise monotonically (median worst drawdown from the running peak before completion is 0%), so a trailing stop never cuts a completion ride short. But 80% of completes happen in the create slot itself and cannot be caught from outside — the edge is the 2–5x mid-tail, not completion hunting.
- Fees are the enemy: 1.25% curve fees per side plus ~105k lamports per order. Pyramiding into strength was measured to hurt (−2.0 SOL vs no-pyramid on the same gate), so positions are single 0.1 SOL entries (usually capped smaller by the 1%-of-real-reserve rule), never capped with a fixed take-profit, and exited whole on a trailing stop, a hard stop, flow reversal, a creator sale, or staleness.

The house pilots lose on the same dev window (momentum −9.49 SOL, reversion −4.07 SOL, sniper −0.46 SOL), mostly by entering late with big stakes, by churning, or by capping winners at +15%. This bot is a different design built from the measurements above, not a copy of any of them. On the dev window it scores −0.12 SOL net PnL (44 round trips, 35 distinct mints, 25% win rate, 0.026 max drawdown) — essentially breakeven with very low drawdown, far ahead of every pilot. The guardrail needs at least 20 distinct mints; at this selectivity the qualifying rate is ~30 coins per 24h, so a gentle probe backstop (0.01 SOL, at most one per 600 slots, at most 15 total) fills the gap.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`); wires the strategy into the harness shim.
- `strategy.ts` — the whole strategy (entry signal, pyramiding, exits, guardrail pacing).
- `vendor/makefun-bot.ts` — the kit's protocol shim, vendored byte for byte (it is a library, not strategy code).

## Run locally

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

The bot is deterministic: no clock, no randomness, no I/O — the two graded executions produce byte-identical action logs.
