// Tideledger — a slow-rotation hourly book for the solana-bars-1h replay.
// Every eight bars it re-ranks the seven symbols by a volatility-damped
// blend of 8h and 36h momentum, keeps the top three with a positive score,
// and sizes total exposure by market breadth (the share of symbols whose
// 36h trend is up): broad strength deploys up to 60% of equity, a narrow
// or falling tape keeps most of the book in cash so fees and drawdown do
// not compound. Between rebalances any position 7% under cost is cut, and
// a kept name that has drifted to twice its target is trimmed back.
// Deterministic throughout: only bar closes and account state decide.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 8;
const KEEP = 3;
const history = new Map<string, number[]>();

function closes(symbol: string): number[] {
  let h = history.get(symbol);
  if (!h) {
    h = [];
    history.set(symbol, h);
  }
  return h;
}

function momentum(h: number[], lookback: number): number {
  if (h.length <= lookback) return 0;
  const past = h[h.length - 1 - lookback];
  return past > 0 ? h[h.length - 1] / past - 1 : 0;
}

function volatility(h: number[]): number {
  const n = Math.min(h.length - 1, 36);
  if (n < 4) return 0.02;
  let mean = 0;
  const rets: number[] = [];
  for (let i = h.length - n; i < h.length; i += 1) {
    const r = h[i - 1] > 0 ? Math.log(h[i] / h[i - 1]) : 0;
    rets.push(r);
    mean += r;
  }
  mean /= rets.length;
  let varSum = 0;
  for (const r of rets) varSum += (r - mean) * (r - mean);
  return Math.max(Math.sqrt(varSum / rets.length), 0.002);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) closes(bar.symbol).push(Number(BigInt(bar.c)));
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    const symbols = state.hello.symbols.map((s) => s.symbol);
    // Hard stops between rebalances: cut anything 7% under cost.
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n || pos.cost === 0n) continue;
      const value = state.value(symbol, pos.qty);
      if (value * 100n < pos.cost * 93n && orders.length < state.hello.caps.max_orders_per_bar) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 800 });
      }
    }
    if (orders.length > 0) return orders;
    if (state.seq % REBALANCE_EVERY !== 0) return [];
    const scored = symbols
      .map((symbol) => {
        const h = closes(symbol);
        const score = (momentum(h, 8) * 0.55 + momentum(h, 36) * 0.45) / (volatility(h) * 10);
        return { symbol, score, up: momentum(h, 36) > 0 };
      })
      .filter((s) => state.close(s.symbol) !== null)
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const breadth = scored.length ? scored.filter((s) => s.up).length / scored.length : 0;
    const deployBps = breadth >= 0.7 ? 6000 : breadth >= 0.45 ? 4200 : breadth >= 0.3 ? 2200 : 800;
    const keep = scored.filter((s) => s.score > 0).slice(0, KEEP);
    const keepSet = new Set(keep.map((s) => s.symbol));
    const totalScore = keep.reduce((sum, s) => sum + s.score, 0);
    // Sell names that dropped out; trim kept names far above target.
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n || orders.length >= state.hello.caps.max_orders_per_bar) continue;
      if (!keepSet.has(symbol)) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 800 });
        continue;
      }
      const pick = keep.find((s) => s.symbol === symbol)!;
      const share = totalScore > 0 ? pick.score / totalScore : 1 / keep.length;
      const target = (state.equity * BigInt(Math.round(deployBps * share))) / 10000n;
      const heldValue = state.value(symbol, pos.qty);
      if (heldValue > target * 2n && heldValue > 0n) {
        const excessQty = (pos.qty * (heldValue - target)) / heldValue;
        if (excessQty > 0n) orders.push({ side: 'sell', symbol, qty: excessQty, max_slippage_bps: 800 });
      }
    }
    if (keep.length === 0) return orders;
    let cashLeft = state.cash;
    for (const pick of keep) {
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
      const share = totalScore > 0 ? pick.score / totalScore : 1 / keep.length;
      const target = (state.equity * BigInt(Math.round(deployBps * share))) / 10000n;
      const heldValue = state.value(pick.symbol, state.positions.get(pick.symbol)?.qty ?? 0n);
      let want = target - heldValue;
      const room = state.weightRoom(pick.symbol);
      if (want > room) want = room;
      if (want > cashLeft) want = cashLeft;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      // Only top up meaningfully; small churn just pays fees and impact.
      if (want < minNotional * 20n) continue;
      const impact = state.impactBps(pick.symbol, want);
      if (impact !== null && impact > 60n) continue;
      orders.push({ side: 'buy', symbol: pick.symbol, notional_quote_units: want, max_slippage_bps: 600 });
      cashLeft -= want;
    }
    return orders;
  },
});
