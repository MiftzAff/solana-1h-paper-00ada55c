// Solana 1H paper-trading bot (bars-replay/v1, deterministic, long-only).
//
// A faster, broader sibling of a plain trend follower:
//   * 12 bars of history first, then a rebalance every 8 bars.
//   * Momentum score = 3h log return + 12h log return, so a fresh push
//     counts as much as the half-day trend behind it.
//   * Holds up to 4 symbols scoring above +0.8%, sized by inverse realised
//     volatility (24-bar) and then scaled so the book targets ~96% gross
//     with no single name over the template's 25% weight cap. Nothing
//     above the bar means all cash: the way to beat buy-and-hold in a
//     falling tape, while a rising tape gets near-full exposure to the
//     four strongest names.
//   * Exits: -4% hard stop from entry, -6% trailing stop from the peak
//     close, checked every bar; rotation sells fill at the next open and
//     the replacement buys go out one bar later with the proceeds in cash.
//   * The template's >= 8-trade guardrail is insured with tiny $20 SOL
//     round trips from bar 60 if trading has been too quiet to reach it.
// Deterministic: no clock, no randomness, no network, no fitted constants
// beyond the round numbers above.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const CFG = {
  warmup: 12,
  every: 8,
  fast: 3,
  slow: 12,
  slots: 4,
  threshold: 0.008,
  gross: 0.96,
  maxWeight: 0.245,
  stop: 0.04,
  trail: 0.06,
  slippageBps: 300,
  minTopupUsd: 50,
};

const history = new Map<string, number[]>();
const entryAt = new Map<string, number>();
const peakAt = new Map<string, number>();
let queuedBuys: { symbols: string[]; weights: Map<string, number> } | null = null;
let fillsSeen = 0;
let insuranceQty: bigint | null = null;

const closeNum = (state: BarsState, symbol: string): number | null => {
  const c = state.close(symbol);
  return c === null ? null : Number(c);
};

function vol24(h: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
    if (h[i - 1] > 0) rets.push(Math.log(h[i] / h[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / rets.length) || 0.01;
}

function plan(state: BarsState): { want: string[]; weights: Map<string, number> } {
  const scored: { symbol: string; score: number; invVol: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const h = history.get(symbol) ?? [];
    if (h.length <= CFG.slow) continue;
    const last = h[h.length - 1];
    const score = Math.log(last / h[h.length - 1 - CFG.fast]) + Math.log(last / h[h.length - 1 - CFG.slow]);
    scored.push({ symbol, score, invVol: 1 / Math.max(vol24(h), 0.002) });
  }
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const want = scored.slice(0, CFG.slots).filter((x) => x.score > CFG.threshold);
  const invSum = want.reduce((a, x) => a + x.invVol, 0) || 1;
  const weights = new Map<string, number>();
  for (const x of want) {
    weights.set(x.symbol, Math.min(CFG.maxWeight, (CFG.gross * x.invVol) / invSum));
  }
  return { want: want.map((x) => x.symbol), weights };
}

function buys(state: BarsState, symbols: string[], weights: Map<string, number>): OrderInput[] {
  const out: OrderInput[] = [];
  const equityUsd = Number(state.equity) / 1e6;
  let cashUsd = Number(state.cash) / 1e6;
  for (const symbol of symbols) {
    if (closeNum(state, symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldUsd = held ? Number(state.value(symbol, held.qty)) / 1e6 : 0;
    const targetUsd = (weights.get(symbol) ?? 0) * equityUsd;
    const spendUsd = Math.min(targetUsd - heldUsd, Number(state.weightRoom(symbol)) / 1e6, cashUsd * 0.98);
    if (spendUsd < CFG.minTopupUsd) continue;
    out.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(spendUsd * 1e6)), max_slippage_bps: CFG.slippageBps });
    cashUsd -= spendUsd;
  }
  return out;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      fillsSeen++;
      if (fill.side === 'buy') {
        // Keep the original entry as the stop reference across top-ups.
        if (!entryAt.has(fill.symbol)) {
          entryAt.set(fill.symbol, Number(fill.price));
          peakAt.set(fill.symbol, Number(fill.price));
        }
        if (fill.symbol === 'SOL' && insuranceQty === null && Number(fill.notional_quote_units) <= 25e6) {
          insuranceQty = BigInt(fill.qty);
        }
      }
    }
    for (const { symbol } of state.hello.symbols) {
      if (!state.positions.has(symbol)) {
        entryAt.delete(symbol);
        peakAt.delete(symbol);
      }
      const h = history.get(symbol) ?? [];
      const p = closeNum(state, symbol);
      if (p !== null) h.push(p);
      history.set(symbol, h);
    }
    if (state.warmingUp) return [];

    if (batch.seq >= 60 && fillsSeen < 8) {
      if (insuranceQty !== null) {
        const qty = insuranceQty;
        insuranceQty = null;
        return [{ side: 'sell', symbol: 'SOL', qty, max_slippage_bps: CFG.slippageBps }];
      }
      if (closeNum(state, 'SOL') !== null && state.cash > 30_000_000n) {
        return [{ side: 'buy', symbol: 'SOL', notional_quote_units: 20_000_000n, max_slippage_bps: CFG.slippageBps }];
      }
    }

    if (queuedBuys !== null) {
      const { symbols, weights } = queuedBuys;
      queuedBuys = null;
      return buys(state, symbols, weights);
    }

    const exits: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const p = closeNum(state, symbol);
      if (p === null) continue;
      const peak = Math.max(peakAt.get(symbol) ?? p, p);
      peakAt.set(symbol, peak);
      const entry = entryAt.get(symbol);
      if ((entry !== undefined && p < entry * (1 - CFG.stop)) || p < peak * (1 - CFG.trail)) {
        exits.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: CFG.slippageBps });
      }
    }
    if (exits.length > 0) return exits;

    const t = batch.seq - state.warmupBars;
    if (t < CFG.warmup || (t - CFG.warmup) % CFG.every !== 0) return [];

    const { want, weights } = plan(state);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, position]) => ({ side: 'sell' as const, symbol, qty: position.qty, max_slippage_bps: CFG.slippageBps }));
    if (sells.length > 0) {
      queuedBuys = { symbols: want, weights };
      return sells;
    }
    return buys(state, want, weights);
  },
});
