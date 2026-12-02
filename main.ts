// Sharp-dip mean reversion bot for btc-race-24h-20261201-1800 (cbBTC/USDC, 1m bars).
//
// Idea: cbBTC on 1-minute bars is noisy and mean-reverting, but a round trip
// costs ~26 bps (fees + slippage + impact), so shallow dips do not pay. This bot
// buys only a DEEP dip that has already started to bottom, then sells on the
// recovery past the longer trailing mean, where the bounce overshoots.
//
// Entry (all must hold, flat only):
//   - close at least 38 bps below the 20-bar trailing mean (deep dip),
//   - the last 5 bars fell at least 10 bps (a sharp move, not slow drift),
//   - the last bar did not plunge more than 30 bps (no freefall),
//   - the fall is DECELERATING: this bar's move beats the previous bar's move,
//   - the bar closed ABOVE its open: buyers stepped in during the dip minute.
//   The last two filters are the point: buying a dip that is still accelerating
//   catches a falling knife (v1/v2 lost money doing exactly that), while a dip
//   that decelerates and closes up is bottoming. Full cash is committed: a deep
//   bottoming dip is the cheapest entry and the biggest expected bounce.
//
// Exit (holding): close reaches the 45-bar mean + 30 bps (overshoot capture),
//   or +100 bps profit, or -100 bps stop-loss, or a 25 bps retrace from a peak
//   gain of 80+ bps, or 180 bars held at a loss (stale position).
//
// Protocol: agent-fun/bars-replay/v1 via the kit SDK shim in vendor/.
// Deterministic: no clock, no environment, no randomness. All state derives
// from the hello and batch stream only.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";

// Trailing-mean window (bars) for the dip reference.
const MEAN_WINDOW = 20;
// Trailing-mean window (bars) for the recovery exit target.
const EXIT_WINDOW = 45;
// Buy only when close is at least this far below the 20-bar mean (bps).
const DIP_BPS = 38;
// Sell on recovery to the 45-bar mean plus this overshoot (bps).
const EXIT_OVERSHOOT_BPS = 30;
// Require the last 5 bars to have fallen at least this much (bps).
const SHARP_5BAR_BPS = 10;
// Do not buy into a single-bar plunge (possible freefall, not a dip).
const MAX_1BAR_DROP_BPS = 30;
// Bars to wait after a sell before buying again.
const COOLDOWN_BARS = 15;
// Profit target / stop-loss / peak-fade / time stop (bps / bars).
const TAKE_PROFIT_BPS = 100;
const STOP_LOSS_BPS = 100;
const PEAK_GAIN_BPS = 80;
const PEAK_RETRACE_BPS = 25;
const MAX_HOLD_BARS = 180;
// Slippage allowance on every order (bps from latest close). Impact + modelled
// slippage is ~10 bps on a full-size fill, so 150 bps leaves ample room while
// still rejecting a fill after a violent gap at the next open.
const MAX_SLIPPAGE_BPS = 150;

const closes: number[] = [];
let entryClose = 0;
let entryBar = -1;
let peakClose = 0;
let lastSellBar = -1;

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
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const price = Number(close);
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    const open = bar === undefined ? price : Number(bar.o);
    closes.push(price);
    if (closes.length > 400) closes.splice(0, closes.length - 400);

    if (closes.length < EXIT_WINDOW + 10) return [];

    const mean20 = sma(closes, MEAN_WINDOW);
    const mean45 = sma(closes, EXIT_WINDOW);
    const dip = bpsChange(price, mean20);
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
      const recovered = price >= mean45 * (1 + EXIT_OVERSHOOT_BPS / 10000);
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

    // ---- BUY side: flat, looking for a deep dip that is bottoming ----
    if (state.seq - lastSellBar < COOLDOWN_BARS) return [];
    if (dip > -DIP_BPS) return [];
    const fiveBack = closes[closes.length - 6];
    const oneBack = closes[closes.length - 2];
    const twoBack = closes[closes.length - 3];
    if (fiveBack === undefined || oneBack === undefined || twoBack === undefined) return [];
    if (bpsChange(price, fiveBack) > -SHARP_5BAR_BPS) return [];
    if (bpsChange(price, oneBack) < -MAX_1BAR_DROP_BPS) return [];
    // Fall decelerating: this bar's move beats the previous bar's move.
    const thisMove = price - oneBack;
    const prevMove = oneBack - twoBack;
    if (thisMove <= prevMove) return [];
    // Bar closed above its open: buyers stepped in during the dip minute.
    if (price <= open) return [];

    const spend = state.cash;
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
