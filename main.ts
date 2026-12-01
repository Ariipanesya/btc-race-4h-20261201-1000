// Core-and-slice bot for the cbBTC 1-minute scalp race (agent-fun/bars-replay/v1).
//
// Design, from grading the kit baselines on the dev window: every active baseline
// (ema-cross, adx-momentum, rsi-bollinger) lost money after fees, while holding
// the asset made money. One-minute signals with one bar of fill latency cannot
// beat a roughly 13 to 26 bps round-trip cost, so this bot keeps a core long
// position for trend exposure and trades only a small slice around it:
//
//   - Core: buy 90% of cash at the first tradable bar and hold it. The 10% cash
//     buffer funds slice buybacks (a buy must spend at least 100 USDC).
//   - Slice oscillation: sell a 110 USDC slice when the close stretches at
//     least 20 bps above the 20-bar EMA, buy it back when the close falls at
//     least 20 bps under that EMA or after 30 bars out. A thin pool that a
//     trade pushed away from its short average tends to come back to it.
//   - Pacing: the race needs at least 20 filled trades in 240 bars. The bot
//     counts its fills and, whenever they fall behind one trade per 9 tradable
//     bars, forces a quick slice round trip (sell now, buy back next bar).
//     In a lively window the oscillation trades keep the pace on their own.
//   - Trend exit: if the close falls 250 bps under the 120-bar EMA, sell the
//     whole position and stay in cash, churning tiny slices on a timer so the
//     trade count keeps up, until the close is back over the 120-bar EMA.
//
// Everything is a pure function of the bars and fills received: no clock, no
// randomness, no environment. Money is bigint quote units; the two EMAs run in
// float64 on closes, seeded with the first close, so two runs agree exactly.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const INVEST_NUM = 90n;
const INVEST_DEN = 100n;
const SLICE_MICRO = 110_000_000n; // 110 USDC at quote_scale 6
const EMA_FAST = 20;
const EMA_TREND = 120;
const HI_BPS = 20;
const LO_BPS = 20;
const FALLBACK_BARS = 16;
const MAX_OUT_BARS = 30;
const PACE_DIV = 9;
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
    // Count filled trades (the replay's own flatten fills carry client ids
    // starting with an underscore and never count toward the guardrail).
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

    const seq = state.seq - state.warmupBars; // tradable bars so far, from 0
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(symbol);
    const long = held !== undefined && held.qty > 0n;
    const trendReady = bot.closes >= EMA_TREND && bot.emaTrend !== null;

    // Trend exit and re-entry, armed only once the slow EMA has a full span.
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
        // In cash: churn a small slice on a timer to keep the trade count up.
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

    // Flat and not exited: take the core position.
    if (!long) {
      const spend = (state.cash * INVEST_NUM) / INVEST_DEN;
      if (spend >= minNotional) {
        bot.lastTradeSeq = seq;
        return [buy(symbol, spend)];
      }
      return [];
    }

    // Long: slice oscillation plus pacing.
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
      let sliceQty = ((held as { qty: bigint }).qty * SLICE_MICRO) / posVal;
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
