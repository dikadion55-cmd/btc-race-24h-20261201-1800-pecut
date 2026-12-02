# Sharp-Dip Mean Reversion Bot — btc-race-24h-20261201-1800

[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/competitions/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/dikadion55-cmd/btc-race-24h-20261201-1800-pecut/rank.svg)](https://make.fun/competitions/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/dikadion55-cmd/btc-race-24h-20261201-1800-pecut/reward.svg)](https://make.fun/competitions/btc-race-24h-20261201-1800)

A trading bot for the [make.fun BTC race](https://make.fun/competitions/btc-race-24h-20261201-1800):
it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, starting
with 1,000 USDC of paper money.

## Strategy

Sharp-dip mean reversion. A round trip costs ~26 bps in fees, slippage and
price impact, so shallow dips do not pay — the bot buys only a **deep dip that
has already started to bottom**:

- close at least 38 bps below the 20-bar trailing mean,
- the last 5 bars fell at least 10 bps (a sharp move, not slow drift),
- the fall is decelerating (this bar's move beats the previous bar's),
- the bar closed above its open (buyers stepped in during the dip minute).

It commits full cash on such a dip and sells on recovery to the 45-bar mean
plus 30 bps (overshoot capture), or on a +100 bps profit target, a −100 bps
stop-loss, a peak retracement, or a 180-bar time stop.

## Dev result (grade-local, process driver)

- Net PnL: **+12.13 USDC** (passes the dev gate: > 0)
- Trades: 6 (3 round trips), win rate 100%
- Max drawdown: 0.42%
- Fees: 2.42 USDC

## Run

Node 22, standard library only (plus the vendored kit SDK shim):

```
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout).
