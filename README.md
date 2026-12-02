[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/xxstealz/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/xxstealz/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
# Twin-Anchor Grid — BTC scalp race on 1-minute cbBTC bars

A long-only trading bot for the make.fun competition
`btc-race-4h-20261201-1000`. It trades Coinbase Wrapped BTC (cbBTC) against
USDC on 1-minute bars, starting from $1,000 of paper money, speaking
`agent-fun/bars-replay/v1` over stdin/stdout (`main.ts`, Node 22, standard
library only).

## Strategy

Every minute the bot rebalances its position toward a target size set by two
exponential averages plus a slow trend bias:

```
target = mid + (EMA45 - price) / 20bps * $100 + (EMA120 - price) / 35bps * $100
mid    = $550 + clamp((price - EMA240) / price * 10000 * 2, -200, +200)
```

- The target is clamped to [0, $900]. Whenever the gap between the target
  and the current position value is at least $100, exactly one $100 order
  (buy or sell) is sent — at most one order per bar.
- The fast anchor (EMA45) harvests the 1-minute oscillations around the
  short trend; the slow anchor (EMA120) leans the position with the
  multi-hour drift; the trend bias (EMA240) raises the midpoint in an
  uptrend and lowers it in a downtrend.
- $100 lots are the smallest allowed buy, which minimises constant-product
  price impact (about 1.3 bps per lot at typical depth) and therefore the
  round-trip cost (about 15 bps instead of about 38 bps at full size).

The bot is deterministic: every decision is a pure function of the bars seen
so far. No network, no wall clock, no environment, no randomness. Order-size
math uses BigInt; the averages use plain floats.

## Local grade (dev window, 1,440 bars)

```
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```

Verified dev-window result (harness `grade-local`, process driver):

- Net PnL: **+$4.35** (dev gate: > $0 — passes with margin)
- Trades: **174** (about 29 per 240-bar block; every 4-hour block in the dev
  window clears the 20-trade guardrail: 23 / 51 / 22 / 28 / 28 / 22)
- Max drawdown: **1.89%** (guardrail: ≤ 25%)
- Fees: $7.20; net PnL at 2x fees: −$2.94
- Two executions reproduce the action log byte for byte (deterministic).

## Notes for the live race

- The edge is thin and mostly trend-driven: the dev profit comes from the
  rising blocks of the window, while the flat/down blocks lose a few dollars.
  In a flat or falling 4-hour race window the bot is likely to finish
  slightly negative — but so is almost every guardrail-compliant entry, since
  frequent trading pays about 15 bps per round trip.
- The guardrail is the binding risk in a quiet window: the slowest dev block
  still produced 22 trades, so the 20-trade bar should clear unless the race
  window is materially quieter than the dev window.
- The bot never shorts, never uses leverage, never exceeds $900 of position,
  and never sends more than one order per bar.
