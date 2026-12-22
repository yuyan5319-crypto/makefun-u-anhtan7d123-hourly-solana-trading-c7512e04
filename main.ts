// Breadth-gated multi-horizon momentum rotation for hourly Solana bars.
//
// Idea: equal-weight buy-and-hold (the baseline to beat) is fully exposed to
// every name all the time. This bot instead (a) sits in cash when market
// breadth is poor, so downtrends hurt less than the baseline, and (b)
// concentrates in the few names with the strongest risk-adjusted momentum
// when breadth is healthy, so uptrends pay more than an equal basket.
// Orders decided on bar k fill at bar k+1 open; a sell's proceeds cannot fund
// a buy in the same reply, so rebalances are spaced out and buys are sized
// from cash on hand only. Everything is deterministic: no clock, no random.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6; // bars between rebalances
const FIRST_TRADE_BAR = 6; // need a little history before scoring
const TOP_N = 4; // most names held at once
const MAX_WEIGHT = 0.24; // per-name cap, just under the 25% harness cap
const STOP_LOSS = -0.07; // exit a position down this much from its cost
const SLIPPAGE_BPS = 300; // generous: hourly memecoin bars move a lot

const closes = new Map<string, number[]>();
let lastRebalance = -100;
let peakEquity = 0;

function ret(hist: number[], bars: number): number {
  if (hist.length <= bars) return 0;
  const past = hist[hist.length - 1 - bars]!;
  return past > 0 ? hist[hist.length - 1]! / past - 1 : 0;
}

function ema(hist: number[], span: number): number {
  const k = 2 / (span + 1);
  let v = hist[0]!;
  for (let i = 1; i < hist.length; i++) v = hist[i]! * k + v * (1 - k);
  return v;
}

function hourlyVol(hist: number[], bars: number): number {
  const n = Math.min(bars, hist.length - 1);
  if (n < 2) return 0.01;
  let mean = 0;
  const rs: number[] = [];
  for (let i = hist.length - n; i < hist.length; i++) {
    const r = Math.log(hist[i]! / hist[i - 1]!);
    rs.push(r);
    mean += r;
  }
  mean /= n;
  let varSum = 0;
  for (const r of rs) varSum += (r - mean) * (r - mean);
  return Math.max(Math.sqrt(varSum / n), 0.001);
}

interface Scored {
  symbol: string;
  score: number;
  trendUp: boolean;
}

function scoreAll(symbols: string[]): Scored[] {
  const out: Scored[] = [];
  for (const symbol of symbols) {
    const hist = closes.get(symbol) ?? [];
    if (hist.length < FIRST_TRADE_BAR + 1) continue;
    // Multi-horizon momentum, short horizons weighted most: hourly crypto
    // trends persist for hours, not days, and the window is only 3 days.
    const mom = 0.45 * ret(hist, 6) + 0.35 * ret(hist, 12) + 0.2 * ret(hist, 24);
    // Penalise jumpy names: the same momentum with half the volatility is
    // worth more and risks less drawdown.
    const score = mom / (1 + 18 * hourlyVol(hist, 24));
    const trendUp = hist[hist.length - 1]! > ema(hist, 24) && ret(hist, 12) > 0;
    out.push({ symbol, score, trendUp });
  }
  return out.sort((a, b) => b.score - a.score);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const price = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      if (!(price > 0)) continue;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(price);
      if (hist.length > 200) hist.shift();
      closes.set(bar.symbol, hist);
    }
    if (state.warmingUp || state.seq < FIRST_TRADE_BAR) return [];

    const orders: OrderInput[] = [];
    const equity = Number(state.equity);

    // Stop-loss first, every bar: a name that has fallen well below cost is
    // exited outright rather than waiting for the next rebalance.
    const stopped = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n || pos.cost === 0n) continue;
      const value = state.value(symbol, pos.qty);
      if (Number(value) / Number(pos.cost) - 1 <= STOP_LOSS) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        stopped.add(symbol);
      }
    }
    if (orders.length > 0) return orders;

    if (state.seq - lastRebalance < REBALANCE_EVERY) return [];
    lastRebalance = state.seq;

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const scored = scoreAll(symbols);
    if (scored.length === 0) return [];

    // Breadth: share of names in an uptrend. Exposure scales with it, from
    // mostly cash in a broad selloff to near-full in a broad rally.
    const breadth = scored.filter((s) => s.trendUp).length / scored.length;
    let exposure = breadth < 0.3 ? 0.15 : breadth < 0.5 ? 0.45 : breadth < 0.7 ? 0.75 : 0.95;
    // Drawdown brake: if equity has slipped well below its peak, halve the
    // exposure until it recovers — the guardrail caps drawdown at 25%, and
    // capital preserved in a bad stretch is what beats buy-and-hold.
    peakEquity = Math.max(peakEquity, equity);
    if (peakEquity > 0 && equity / peakEquity - 1 < -0.08) exposure *= 0.5;

    // Require a minimum momentum edge, not merely a positive score, so the
    // bot does not pay fees and slippage chasing noise.
    const picks = scored.filter((s) => s.score > 0.002).slice(0, TOP_N);
    const totalScore = picks.reduce((sum, s) => sum + s.score, 0);
    const target = new Map<string, number>();
    for (const pick of picks) {
      const w = totalScore > 0 ? (exposure * pick.score) / totalScore : 0;
      target.set(pick.symbol, Math.min(w, MAX_WEIGHT));
    }

    // Sells: leave names no longer picked, trim names above target weight.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n || stopped.has(symbol)) continue;
      const value = Number(state.value(symbol, pos.qty));
      const targetValue = (target.get(symbol) ?? 0) * equity;
      if (value <= targetValue * 1.15) continue; // small drift is not worth fees
      const sellValue = value - targetValue;
      const qty = sellValue >= value * 0.98
        ? pos.qty
        : (pos.qty * BigInt(Math.floor((sellValue / value) * 1e6))) / 1_000_000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    }

    // Buys: top up picked names toward target, funded by cash on hand only
    // (this bar's sell proceeds arrive too late to spend).
    let cash = Number(state.cash);
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    for (const pick of picks) {
      const held = state.positions.get(pick.symbol);
      const heldValue = held ? Number(state.value(pick.symbol, held.qty)) : 0;
      const want = (target.get(pick.symbol) ?? 0) * equity - heldValue;
      if (want < equity * 0.02) continue; // ignore dust adjustments
      const spend = Math.min(want, cash * 0.98, Number(state.weightRoom(pick.symbol)));
      if (spend < Math.max(minNotional, equity * 0.01)) continue;
      orders.push({
        side: 'buy',
        symbol: pick.symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cash -= spend;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
