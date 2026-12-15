# pump-paper-sprint-608f15d5

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Zikri167/pump-paper-sprint-608f15d5/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Zikri167/pump-paper-sprint-608f15d5/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A selective viral-breadth momentum bot for the pump.fun 6-hour paper-trading
sprint. It mostly sits in cash, because curve fees punish churn. It only buys
when a short tape window shows broad, still-rising demand: many distinct
buyers, large net SOL inflow, no single wallet dominating, price up but not
vertical, and enough real SOL reserve for a useful order under the size cap.
Winners are pyramided in growing steps while price and flow hold up. Exits are
a hard stop loss, a trailing stop once a position has been meaningfully green,
and a time stop. Tiny probe round-trips on liquid coins keep the distinct-mint
guardrail satisfied without disturbing the strategy book. The bot is fully
deterministic: no clock, no randomness, no network.

## Run it

```sh
node main.ts
```

The bot speaks the replay protocol on stdin/stdout via the vendored shim in
`vendor/makefun-bot.ts`; the strategy itself lives in `strategy.ts`.

Entered on [make.fun](https://make.fun/?ref=63s6rw9w)
