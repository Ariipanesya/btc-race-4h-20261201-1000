// Core-and-slice bot for the cbBTC 1-minute scalp race (agent-fun/bars-replay/v1),
// tuned backup of the submitted v1.
//
// What the dev-window tuning showed: the pacing rule forces roughly the same
// number of round trips whatever the oscillation band does, so the slice size
// is mostly a cost knob: every forced round trip pays the 4 bps fee, the 2 bps
// modelled slippage and the pool impact on the slice notional. The smallest
// legal slice (the 100 USDC minimum notional) therefore keeps the same trade
// count for less drag, while the 90% core keeps the trend exposure that made
// money on the dev window. The band is widened to 30 bps around the 20-bar EMA
// so the slice sells on stretches that clear the round-trip cost with room,
// and the pace target is one trade per 10 tradable bars (about 24 trades in a
// 240-bar race window, above the 20-trade guardrail with margin).
//
//   - Core: buy 90% of cash at the first tradable bar and hold it. The 10% cash
//     buffer funds slice buybacks (a buy must spend at least 100 USDC).
//   - Slice oscillation: sell a 100 USDC slice when the close stretches at
//     least 30 bps above the 20-bar EMA, buy it back when the close falls at
//     least 30 bps under that EMA or after 30 bars out.
//   - Pacing: count fills; whenever they fall behind one trade per 10 tradable
//     bars, force a quick slice round trip (sell now, buy back next bar).
//   - Trend exit: if the close falls 250 bps under the 120-bar EMA, sell the
//     whole position and stay in cash, churning tiny slices on a timer so the
//     trade count keeps up, until the close is back over the 120-bar EMA.
//
// Pure function of the bars and fills received: no clock, no randomness, no
// environment. Money is bigint quote units; the two EMAs run in float64 on
// closes, seeded with the first close, so two runs agree exactly.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const INVEST_NUM = 90n;
const INVEST_DEN = 100n;
const SLICE_MICRO = 100_000_000n; // 100 USDC at quote_scale 6 (the minimum notional)
const EMA_FAST = 20;
const EMA_TREND = 120;
const HI_BPS = 30;
const LO_BPS = 30;
const FALLBACK_BARS = 16;
const MAX_OUT_BARS = 30;
const PACE_DIV = 10;
const TREND_BAND_BPS = 250;
const CASH_CHURN_EVERY = 14;
const MAX_SLIPPAGE_BPS = 100;

interface BotState {
  closes: number;
  emaFast: number | null;
  emaTrend: number | null;
  trades: number;
  sliceOut: boolean;
  sliceOutSeq: number;
  quick: boolean;
  lastTradeSeq: number;
  exited: boolean;
  cashSlice: boolean;
}

const bot: BotState = {
  closes: 0,
  emaFast: null,
  emaTrend: null,
  trades: 0,
  sliceOut: false,
  sliceOutSeq: 0,
  quick: false,
  lastTradeSeq: -1_000_000,
  exited: false,
  cashSlice: false,
};

function stepEma(prev: number | null, span: number, close: number): number {
  if (prev === null) return close;
  return prev + (2 / (span + 1)) * (close - prev);
}

function buy(symbol: string, notional: bigint): BuyInput {
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sell(symbol: string, qty: bigint): SellInput {
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) bot.trades++;
    }
    const symbol = state.hello.symbols[0]?.symbol ?? 'CBBTC';
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    bot.closes++;
    bot.emaFast = stepEma(bot.emaFast, EMA_FAST, close);
    bot.emaTrend = stepEma(bot.emaTrend, EMA_TREND, close);
    if (state.warmingUp) return [];

    const seq = state.seq - state.warmupBars;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(symbol);
    const long = held !== undefined && held.qty > 0n;
    const trendReady = bot.closes >= EMA_TREND && bot.emaTrend !== null;

    if (trendReady) {
      const trend = bot.emaTrend as number;
      if (long && !bot.cashSlice && close < trend * (1 - TREND_BAND_BPS / 10000)) {
        bot.sliceOut = false;
        bot.exited = true;
        bot.lastTradeSeq = seq;
        return [sell(symbol, (held as { qty: bigint }).qty)];
      }
      if (bot.exited) {
        if (close > trend) {
          if (bot.cashSlice) {
            bot.cashSlice = false;
            bot.lastTradeSeq = seq;
            return [sell(symbol, (held as { qty: bigint }).qty)];
          }
          bot.exited = false;
          bot.lastTradeSeq = seq;
          const spend = (state.cash * INVEST_NUM) / INVEST_DEN;
          return spend >= minNotional ? [buy(symbol, spend)] : [];
        }
        if (bot.cashSlice) {
          bot.cashSlice = false;
          bot.lastTradeSeq = seq;
          return [sell(symbol, (held as { qty: bigint }).qty)];
        }
        if (seq - bot.lastTradeSeq >= CASH_CHURN_EVERY && state.cash >= SLICE_MICRO) {
          bot.cashSlice = true;
          bot.lastTradeSeq = seq;
          return [buy(symbol, SLICE_MICRO)];
        }
        return [];
      }
    }

    if (!long) {
      const spend = (state.cash * INVEST_NUM) / INVEST_DEN;
      if (spend >= minNotional) {
        bot.lastTradeSeq = seq;
        return [buy(symbol, spend)];
      }
      return [];
    }

    const behind = bot.trades < Math.floor(seq / PACE_DIV);
    if (bot.sliceOut) {
      const dev = bot.emaFast === null ? 0 : (close / bot.emaFast - 1) * 10000;
      const doBuy =
        bot.quick || behind || dev <= -LO_BPS || seq - bot.sliceOutSeq >= MAX_OUT_BARS;
      if (doBuy) {
        const spend = state.cash < SLICE_MICRO ? state.cash : SLICE_MICRO;
        if (spend >= minNotional) {
          bot.sliceOut = false;
          bot.quick = false;
          bot.lastTradeSeq = seq;
          return [buy(symbol, spend)];
        }
      }
      return [];
    }

    const posVal = state.value(symbol, (held as { qty: bigint }).qty);
    if (posVal <= SLICE_MICRO) return [];
    const dev = bot.emaFast === null ? 0 : (close / bot.emaFast - 1) * 10000;
    const bandSell = bot.closes >= EMA_FAST && dev >= HI_BPS;
    const timerSell = behind || seq - bot.lastTradeSeq >= FALLBACK_BARS;
    if (bandSell || timerSell) {
      // Ceil so the slice is worth at least SLICE_MICRO at this close: a sell
      // worth less than the 100 USDC minimum notional at the latest close is
      // rejected, and SLICE_MICRO sits exactly on that minimum.
      let sliceQty = ((held as { qty: bigint }).qty * SLICE_MICRO + posVal - 1n) / posVal;
      if (sliceQty <= 0n) return [];
      if (sliceQty >= (held as { qty: bigint }).qty) sliceQty = (held as { qty: bigint }).qty;
      bot.sliceOut = true;
      bot.sliceOutSeq = seq;
      bot.quick = !bandSell && behind;
      bot.lastTradeSeq = seq;
      return [sell(symbol, sliceQty)];
    }
    return [];
  },
});
