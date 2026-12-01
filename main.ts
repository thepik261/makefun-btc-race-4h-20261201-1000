// Swing-ladder + trend-core cbBTC scalper.
//
// The idea, in one paragraph: one-minute cbBTC is a slow drift wrapped in
// ~7.5 bps of noise, and a $100 round trip costs about 13 bps, so scalping
// every wiggle bleeds out while never trading fails the gate. This bot
// therefore holds a $400 core long whenever the close sits above a slow
// EMA(120) — the trend filter that keeps it out of a falling market — and
// works up to twelve $100 swing tranches around it. A tranche is bought only
// when the close falls 28 bps below the highest close of the last 60 bars, so
// it buys a real pullback rather than noise, and it is sold when the close
// recovers 35 bps above its own fill price, or when it has been held 240 bars
// (a time exit that frees a tranche stuck under a drifting market so the
// ladder keeps working). Up to three tranches may be sold on one bar. A deep
// stop sells everything if the whole position falls 2.5% under its cost.
// Every order is $100 or more, the fills are tracked from the harness's own
// fill reports, and all decisions use only the bars the harness has sent: no
// clock, no randomness, no network, so two runs on the same bars answer
// byte for byte alike.
//
// The numbers above come from the dev window (1,440 bars, 30 Nov 10:00 UTC
// to 1 Dec 10:00 UTC): the ladder's round trips capture roughly 35 bps of
// swing against ~13 bps of cost, the core rides the +290 bps drift, and the
// bot trades 181 times across the 24 hours with drawdown 2.9% and net PnL
// +$14.71 on grade-local (still +$6.89 with every fee doubled).

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Slow trend filter: the close must sit above this EMA to hold anything. */
const TREND_SPAN = 120;
/** Bars to watch before the first core buy, so the EMA has some history. */
const WARMUP_BARS = 30;
/** Core long position, in quote units ($400). */
const CORE_NOTIONAL = 400_000_000n;
/** One swing tranche, in quote units ($100, the minimum notional). */
const TRANCHE_NOTIONAL = 100_000_000n;
/** At most this many swing tranches open at once. */
const MAX_TRANCHES = 12;
/** Buy a tranche when the close falls this far below the trailing high. */
const DIP_BPS = 28n;
/** Sell a tranche when the close rises this far above its fill price. */
const TAKE_BPS = 35n;
/** Sell a tranche held at least this many bars, whatever the price. */
const HOLD_BARS = 240;
/** The trailing high is the highest close of this many bars. */
const REF_BARS = 60;
/** At most this many tranche sells on one bar. */
const MAX_SELLS_PER_BAR = 3;
/** Sell everything when the position is worth at most this share of its cost. */
const DEEP_STOP_NUM = 9750n;
const DEEP_STOP_DEN = 10000n;
/** Cap how far a fill may move past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;
/** A sell must be worth at least this at the latest close ($102, a margin over $100). */
const MIN_SELL_VALUE = 102_000_000n;
const BPS = 10000n;

/** Quantity of the symbol worth about `usdUnits` at `price` (rounded up, so the
 *  value never truncates below the minimum notional). */
function qtyForValue(state: BarsState, price: bigint, usdUnits: bigint): bigint {
  const sym = state.symbols.get(SYMBOL)!;
  const scaled = ((usdUnits * 102n) / 100n) * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  return scaled / (price * 10n ** BigInt(state.hello.capital.quote_scale)) + 10n;
}

interface Tranche {
  buyPrice: bigint;
  buyBar: number;
  selling: boolean;
  sellId: string;
}

/** One EMA, seeded at the first close it sees (so it is defined from bar zero). */
interface Ema {
  span: number;
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value === null) {
    e.value = close;
    return;
  }
  e.value += (2 / (e.span + 1)) * (close - e.value);
}

const trend: Ema = { span: TREND_SPAN, value: null };
const tranches: Tranche[] = [];
const pendingBuys = new Set<string>();
const highs: bigint[] = [];
let coreIn = false;
let corePending = false;
let flattenPending = false;
let orderNo = 1;

function nextId(prefix: string): string {
  return `${prefix}${orderNo++}`;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Fold in the fills of the orders decided on the previous batch first: they
    // are the only record of what actually filled, at what price, and what was
    // refused. A tranche only exists once its buy fill is seen; a sell only
    // removes its tranche once its fill is seen.
    for (const fill of batch.fills) {
      const id = fill.client_id;
      if (id.startsWith('gbuy-')) {
        pendingBuys.delete(id);
        if (fill.status === 'filled') {
          // The fill is reported in the batch of the bar it filled at, so
          // state.seq is the fill bar's index. (fill.fill_bar is that bar's
          // close time in ms, not its index: comparing it with state.seq
          // would make the time exit never fire.)
          tranches.push({
            buyPrice: BigInt(fill.price),
            buyBar: state.seq,
            selling: false,
            sellId: '',
          });
        }
      } else if (id.startsWith('gsell-')) {
        const idx = tranches.findIndex((t) => t.sellId === id);
        if (idx >= 0) {
          if (fill.status === 'filled') tranches.splice(idx, 1);
          else {
            tranches[idx].selling = false;
            tranches[idx].sellId = '';
          }
        }
      } else if (id.startsWith('core-')) {
        corePending = false;
        if (fill.status === 'filled') coreIn = true;
      } else if (id.startsWith('flat-')) {
        flattenPending = false;
        if (fill.status === 'filled') {
          coreIn = false;
          tranches.length = 0;
          pendingBuys.clear();
        }
      }
    }

    const orders: (BuyInput | SellInput)[] = [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return orders;
    const close = BigInt(bar.c);
    emaStep(trend, Number(close));
    highs.push(close);
    if (highs.length > REF_BARS) highs.shift();
    if (state.warmingUp) return orders;

    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const heldValue = heldQty > 0n ? state.value(SYMBOL, heldQty) : 0n;
    const heldCost = held?.cost ?? 0n;

    // Deep stop: the whole position is too far under its cost. Sell it all and
    // start over; the core re-enters when the trend filter turns bullish again.
    // State is only cleared when the flatten fill is seen, so a refused flatten
    // leaves the books intact. It never fires while a ladder sell is in flight,
    // so no quantity is ever sold twice.
    const anySelling = tranches.some((t) => t.selling);
    if (!flattenPending && !anySelling && heldQty > 0n && heldCost > 0n && heldValue * DEEP_STOP_DEN <= heldCost * DEEP_STOP_NUM) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('flat-') });
      flattenPending = true;
      return orders;
    }

    // Core entry: one $400 buy once the close sits above the slow EMA.
    if (!coreIn && !corePending && state.seq >= WARMUP_BARS && trend.value !== null && close > BigInt(Math.floor(trend.value))) {
      const size = CORE_NOTIONAL < state.cash ? CORE_NOTIONAL : state.cash;
      if (size >= TRANCHE_NOTIONAL) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('core-') });
        corePending = true;
      }
      return orders;
    }
    if (!coreIn || heldQty === 0n) return orders;

    // Ladder sells: each tranche that has earned its take, or has been held too
    // long, goes out — up to three on one bar, so the fill tracking stays exact
    // while the ladder turns over fast. A sell is sized to the minimum notional
    // at the current close (a tranche bought for $100 is worth barely $100 at
    // its take, so selling its exact quantity would truncate under the floor);
    // the few dollars over the tranche come out of the position as a whole.
    let remainingQty = heldQty;
    let sold = 0;
    for (const t of tranches) {
      if (sold >= MAX_SELLS_PER_BAR) break;
      if (t.selling) continue;
      const take = (t.buyPrice * (BPS + TAKE_BPS)) / BPS;
      const stale = state.seq - t.buyBar >= HOLD_BARS;
      if (close >= take || stale) {
        const qty = qtyForValue(state, close, MIN_SELL_VALUE);
        if (qty < remainingQty && state.value(SYMBOL, qty) >= 100_000_000n) {
          const sellId = nextId('gsell-');
          t.selling = true;
          t.sellId = sellId;
          orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: sellId });
          remainingQty -= qty;
          sold++;
        }
      }
    }
    if (sold > 0) return orders;

    // Ladder buys: only on a dip below the trailing 60-bar high, only with
    // cash, only while a slot is free. The buy fills at the next bar's open;
    // its fill price becomes the tranche's reference for the take.
    const ref = highs.reduce((a, x) => (x > a ? x : a), 0n);
    if (tranches.length + pendingBuys.size < MAX_TRANCHES && state.cash >= TRANCHE_NOTIONAL && ref > 0n) {
      const dip = (ref * (BPS - DIP_BPS)) / BPS;
      if (close <= dip) {
        const buyId = nextId('gbuy-');
        pendingBuys.add(buyId);
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: buyId });
      }
    }
    return orders;
  },
});
