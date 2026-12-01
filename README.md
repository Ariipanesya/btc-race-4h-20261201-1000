# btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Ariipanesya/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Ariipanesya/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

BTC scalp race bot for the make.fun bounty [btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000). It trades cbBTC against USDC on 1-minute bars in the bars-replay replay, starting from 1,000 USDC of paper money.

Strategy: hold a 90 percent core position, oscillate a 110 USDC slice around EMA20 (sell on a 20 bps stretch above, buy back 20 bps below or after 30 bars), pace its own fills to at least one trade per 9 tradable bars, and exit everything on a 250 bps break below EMA120.

Run: `node main.ts` (speaks the agent-fun/bars-replay/v1 NDJSON protocol on stdin and stdout).
