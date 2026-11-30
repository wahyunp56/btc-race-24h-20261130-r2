// BTC 24h race bot: a sliced core-long position with a momentum sleeve.
//
// The race is 1,440 one-minute bars of cbBTC against USDC, $1,000 of paper
// money, long only. Every fill pays 4 bps in fees, 2 bps of modelled
// slippage, and constant-product impact against the bar's pool depth, so a
// full-size round trip costs roughly 26 bps. At one-minute scale almost no
// fast signal survives that cost, which shapes the whole design:
//
//   - The bot stays invested most of the time (a permanent 50% core), because
//     the money in this market is the slow drift, not the minute-to-minute
//     noise. It only moves the other 50% (the sleeve), and only when a
//     20-bar move is big enough to be worth paying for.
//   - It enters and exits in small slices, because a $100 fill moves its own
//     price by about 0.7 bps while a $1,000 fill moves it by about 7 bps.
//   - It trades rarely: the sleeve only switches on a confirmed 20-bar move,
//     and the two thresholds leave a dead band in between, so whipsaws stay
//     cheap.
//
// Plan, in bar order (bar 0 is the first tradeable bar of the window):
//   1. Bars 0-9: buy $100 a bar until the $1,000 is invested.
//   2. From bar 20: watch the 20-bar return. At +20 bps or more, hold 100%
//      long. At -30 bps or less, cut to the 50% core. In between, keep the
//      current target. A switch moves the whole sleeve in a single order.
//   3. Bars 1430-1438: sell about $111 a bar, so most of the position is
//      gone before the engine flattens whatever is left at the last close.
//
// Everything is deterministic BigInt arithmetic on the closes: no clock, no
// environment, no files, no randomness. Two runs on the same bars place
// exactly the same orders.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 500;
const MIN_NOTIONAL = 1000000n; // $1, in quote units (quote scale 6).
const CAPITAL = 1000000000n; // $1,000, in quote units.

// Strategy settings.
const LOOKBACK = 20; // Bars in the momentum signal.
const ENTER_BPS = 20; // 20-bar rise that restores the full position.
const EXIT_BPS = 30; // 20-bar fall that cuts the sleeve to the core.
const CORE_PER_MILLE = 500; // The permanent core: half of equity stays long.
const ENTRY_SLICES = 10; // $100 a bar over the first 10 bars.
const EXIT_SLICES = 9; // About $111 a bar over the last 9 tradeable bars.
const LAST_BAR = 1439; // Bars are 0-based; the window holds 1,440 bars.

const closes: bigint[] = []; // Every CBBTC close seen so far.
let barIndex = -1; // Tradeable bars seen so far (0-based).
let targetPerMille = 1000; // Start fully long; the sleeve only cuts from here.

// The return of `now` over `before`, in basis points, floored toward
// negative infinity: a true -29.6 bps move must read as -30, not -29.
// Plain BigInt division truncates toward zero, so a negative numerator with
// a remainder needs one step down. Prices are always positive.
function returnBps(now: bigint, before: bigint): bigint {
  const scaled = (now - before) * 10000n;
  let q = scaled / before;
  if (scaled % before !== 0n && scaled < 0n) q -= 1n;
  return q;
}

// How much of the symbol a quote-unit amount buys at `price`, rounded UP,
// so a sell is always worth at least the amount it is meant to cover.
// The conversion uses the symbol's own scales, read from the hello message:
// value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale).
function qtyForValue(state: any, value: bigint, price: bigint): bigint {
  const sym = state.symbols.get(SYMBOL);
  const num = value * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return (num + den - 1n) / den;
}

// A sell order for `sellValue` quote units at `price`, rounded up, never
// more than `heldQty`. Null when the quantity rounds to nothing.
function sellOrder(state: any, sellValue: bigint, price: bigint, heldQty: bigint) {
  let q = qtyForValue(state, sellValue, price);
  if (q > heldQty) q = heldQty;
  if (q <= 0n) return null;
  return { side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    const close = state.close(SYMBOL);
    if (close === null) return [];
    closes.push(close);
    if (state.warmingUp) return [];
    barIndex++;

    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const heldValue = state.value(SYMBOL, heldQty, close);
    const equity = state.equity;

    // 1. Sliced entry: $100 a bar for the first ENTRY_SLICES bars.
    if (barIndex < ENTRY_SLICES) {
      const slice = CAPITAL / BigInt(ENTRY_SLICES);
      const spend = state.cash < slice ? state.cash : slice;
      if (spend < MIN_NOTIONAL) return [];
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    // 3. Sliced exit: the last EXIT_SLICES tradeable bars sell about $111 a
    // bar, so the position is mostly gone before the engine's flatten at
    // the last close (which would pay full-size impact on the remainder).
    if (barIndex >= LAST_BAR - EXIT_SLICES && barIndex <= LAST_BAR - 1) {
      if (heldQty === 0n) return [];
      const slice = CAPITAL / BigInt(EXIT_SLICES);
      const sellValue = heldValue < slice ? heldValue : slice;
      const order = sellOrder(state, sellValue, close, heldQty);
      if (order === null) return [];
      return [order];
    }

    // 2. Momentum sleeve: the 20-bar return sets the target weight. A fall
    // of EXIT_BPS or more cuts to the 50% core; a rise of ENTER_BPS or
    // more restores 100%. Between the two, hold the current target: that
    // dead band is what keeps the trade count near 35 per window.
    if (closes.length <= LOOKBACK) return [];
    const then = closes[closes.length - 1 - LOOKBACK]!;
    const change = returnBps(close, then);
    if (change <= -BigInt(EXIT_BPS)) targetPerMille = CORE_PER_MILLE;
    else if (change >= BigInt(ENTER_BPS)) targetPerMille = 1000;

    const targetValue = (equity * BigInt(targetPerMille)) / 1000n;
    const gap = targetValue - heldValue;
    if (gap > MIN_NOTIONAL) {
      const room = state.weightRoom(SYMBOL);
      let spend = gap < room ? gap : room;
      if (spend > state.cash) spend = state.cash;
      if (spend < MIN_NOTIONAL) return [];
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (gap < -MIN_NOTIONAL) {
      let sellValue = -gap;
      if (sellValue > heldValue) sellValue = heldValue;
      if (sellValue < MIN_NOTIONAL) return [];
      const order = sellOrder(state, sellValue, close, heldQty);
      if (order === null) return [];
      return [order];
    }
    return [];
  },
});
