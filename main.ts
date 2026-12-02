// Sharp-dip mean reversion bot for btc-race-24h-20261201-1800 (cbBTC/USDC, 1m bars).
//
// Idea: cbBTC on 1-minute bars is noisy and mean-reverting around its trailing
// average. A round trip costs ~26 bps (fees + slippage + impact), so we only buy
// when the price has fallen sharply below its trailing mean — a dip deep enough
// that a bounce back to the mean pays for the round trip — and we sell on the
// recovery to the mean, on a small profit target, or on a protective stop-loss.
// We never trade flat bars, never chase a rising price, and never hold through
// a confirmed downtrend: every position carries a stop and a time limit.
//
// Protocol: agent-fun/bars-replay/v1 via the kit SDK shim in vendor/.
// Deterministic: no clock, no environment, no randomness. All state derives
// from the hello and batch stream only.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";

// Trailing-mean window (bars) for the dip reference.
const MEAN_WINDOW = 45;
// Buy only when close is at least this far below the trailing mean (bps).
// V1 at 26 bps lost $4.78 on 20 trades: a 26 bps bounce barely covers the
// ~26 bps round-trip cost, so only deeper dips (bigger bounce vs. cost) earn.
const DIP_BPS = 35;
// Extra depth tiers for sizing: deeper dip -> larger fraction of cash.
const DIP_DEEP_BPS = 50;
const DIP_VERY_DEEP_BPS = 70;
// Require the last 5 bars to have fallen at least this much (bps): the dip
// must be a sharp move, not a slow drift below the mean.
const SHARP_5BAR_BPS = 10;
// Do not buy into a single-bar plunge (possible freefall, not a dip).
const MAX_1BAR_DROP_BPS = 30;
// Bars to wait after a sell before buying again.
const COOLDOWN_BARS = 15;
// Sell when the close recovers to the trailing mean (any gain counts then),
// or on a profit target, a stop-loss, a peak retracement, or a time stop.
const TAKE_PROFIT_BPS = 60;
const STOP_LOSS_BPS = 100;
const PEAK_GAIN_BPS = 80;
const PEAK_RETRACE_BPS = 25;
const MAX_HOLD_BARS = 180;
// Slippage allowance on every order (bps from latest close). Impact + modelled
// slippage is ~10 bps on a full-size fill, so 150 bps leaves ample room while
// still rejecting a fill after a violent gap up/down at the next open.
const MAX_SLIPPAGE_BPS = 150;

const closes: number[] = [];
let entryClose = 0;
let entryBar = -1;
let peakClose = 0;
let lastSellBar = -1;
let peakEquity = 1000000000n;

function sma(values: number[], window: number): number {
  let sum = 0;
  const start = values.length - window;
  for (let i = start; i < values.length; i++) sum += values[i];
  return sum / window;
}

function bpsChange(now: number, ref: number): number {
  return ((now - ref) / ref) * 10000;
}

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const price = Number(close);
    closes.push(price);
    if (closes.length > 400) closes.splice(0, closes.length - 400);

    // Track peak equity for drawdown awareness (informational; sizing is
    // dip-driven, exits are price-driven, so no equity-based panic selling).
    if (state.equity > peakEquity) peakEquity = state.equity;

    if (closes.length < MEAN_WINDOW + 10) return [];

    const mean = sma(closes, MEAN_WINDOW);
    const dip = bpsChange(price, mean);
    const pos = state.positions.get(SYMBOL);
    const heldQty = pos?.qty ?? 0n;

    // ---- SELL side: we hold a position ----
    if (heldQty > 0n) {
      if (entryClose === 0) entryClose = price;
      if (price > peakClose) peakClose = price;
      const gain = bpsChange(price, entryClose);
      const peakGain = bpsChange(peakClose, entryClose);
      const retrace = bpsChange(price, peakClose);
      const heldBars = state.seq - entryBar;
      const recovered = price >= mean;
      const takeProfit = gain >= TAKE_PROFIT_BPS;
      const stopLoss = gain <= -STOP_LOSS_BPS;
      const peakFaded = peakGain >= PEAK_GAIN_BPS && retrace <= -PEAK_RETRACE_BPS;
      const stale = heldBars >= MAX_HOLD_BARS && gain < 0;
      if (recovered || takeProfit || stopLoss || peakFaded || stale) {
        lastSellBar = state.seq;
        entryClose = 0;
        entryBar = -1;
        peakClose = 0;
        return [
          {
            side: "sell",
            symbol: SYMBOL,
            qty: heldQty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
      return [];
    }

    // ---- BUY side: flat, looking for a sharp dip ----
    if (state.seq - lastSellBar < COOLDOWN_BARS) return [];
    if (dip > -DIP_BPS) return [];
    const fiveBack = closes[closes.length - 6];
    const oneBack = closes[closes.length - 2];
    if (fiveBack === undefined || oneBack === undefined) return [];
    if (bpsChange(price, fiveBack) > -SHARP_5BAR_BPS) return [];
    if (bpsChange(price, oneBack) < -MAX_1BAR_DROP_BPS) return [];

    // Size from dip depth: a deeper dip is a cheaper entry and a bigger
    // expected bounce, so it earns a bigger fraction of cash.
    let fractionBps = 5500n; // 55% of cash
    if (dip <= -DIP_VERY_DEEP_BPS) fractionBps = 10000n;
    else if (dip <= -DIP_DEEP_BPS) fractionBps = 8000n;
    let spend = (state.cash * fractionBps) / 10000n;
    const room = state.weightRoom(SYMBOL);
    if (spend > room) spend = room;
    if (spend < 1000000n) return [];
    entryClose = price;
    entryBar = state.seq;
    peakClose = price;
    return [
      {
        side: "buy",
        symbol: SYMBOL,
        notional_quote_units: spend,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      },
    ];
  },
});
