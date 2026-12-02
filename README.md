# Breakout Rider

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Nghyuu/stocks-race-24h-20261202-0400-entry/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Nghyuu/stocks-race-24h-20261202-0400-entry/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A trend-following bot for the tokenized-stock race (NVDAX, QQQX, SPYX, TSLAX).
Each symbol drifts sideways most minutes and then jumps in a burst, and a round
trip costs about 42 bps in fees, slippage and pool impact — so the bot only
buys when a burst is already under way and big enough to pay for itself: the
fast EMA (5 min) must sit above the slow EMA (15 min), the last 15 minutes
must have risen at least 35 bps and the last 60 minutes at least 50 bps, and
the symbol's recent minute-to-minute wiggle must clear a small floor so dead
flat symbols are left alone. Each entry risks 35% of equity. Once in, the bot
rides the move with a 120 bps trailing stop below the best close since entry
and banks a quarter of the position at each of +70, +130 and +200 bps, with
the remaining quarter sold at a 250 bps take-profit or when the hold gets too
old. After any exit the symbol rests briefly before it can be bought again.
Long only, no leverage, deterministic — no clock, no environment, no
randomness.
