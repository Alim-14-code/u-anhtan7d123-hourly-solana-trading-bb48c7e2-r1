import { BPS, runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const ASSETS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const MAX_SEATS = 4;
const COOLDOWN = 4;
const SLIPPAGE_BPS = 80;
const TP_BPS = 420n;
const STOP_BPS = 200n;
const TRAIL_BPS = 100n;
const PEAK_TRIGGER_BPS = 200n;
const MAX_HOLD = 22;

interface Track {
  entryPrice: bigint;
  entryBar: number;
  highPeak: bigint;
}

const state = {
  positions: new Map<string, Track>(),
  barCount: 0,
  tradeCount: 0,
  cooldownBars: new Map<string, number>(),
  // lastBars[symbol] = array of close prices (newest last), capped at 72
  lastBars: new Map<string, bigint[]>(),
};

function getHistory(symbol: string, lookback: number): bigint[] {
  const bars = state.lastBars.get(symbol) ?? [];
  return bars.slice(-lookback);
}

function median(values: bigint[]): bigint {
  const arr = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = arr.length >> 1;
  return arr.length % 2 === 0 ? (arr[mid - 1] + arr[mid]) / 2n : arr[mid];
}

function ret(from: bigint, to: bigint): bigint {
  return from === 0n ? 0n : ((to - from) * BPS) / from;
}

await runBars({
  onBatch(s) {
    // (1) Record bars during warmingUp too; barCount only on scored bars
    for (const sym of ASSETS) {
      const c = s.close(sym);
      if (c === null) continue;
      const bars = state.lastBars.get(sym) ?? [];
      bars.push(c);
      if (bars.length > 72) bars.splice(0, bars.length - 72);
      state.lastBars.set(sym, bars);
    }

    if (s.warmingUp) return [];

    // barCount counts scored bars only
    state.barCount++;

    // Sync: if a symbol is no longer held in s.positions, clean up tracking + set cooldown
    for (const sym of [...state.positions.keys()]) {
      if (!s.positions.has(sym)) {
        state.positions.delete(sym);
        state.cooldownBars.set(sym, COOLDOWN);
      }
    }

    // Decrement cooldowns
    for (const [sym, cd] of state.cooldownBars) {
      if (cd > 0) state.cooldownBars.set(sym, cd - 1);
    }

    const orders: (BuyInput | SellInput)[] = [];

    // ---- Exit logic for existing positions ----
    for (const [sym, t] of state.positions) {
      const c = s.close(sym);
      const held = s.positions.get(sym);
      if (c === null || held === undefined || held.qty <= 0n) continue;

      const trailStop = t.highPeak - (t.highPeak * TRAIL_BPS) / BPS;

      const hitTp = c >= t.entryPrice + (t.entryPrice * TP_BPS) / BPS;
      const hitStop = c <= t.entryPrice - (t.entryPrice * STOP_BPS) / BPS;
      const hitTrail = t.highPeak >= t.entryPrice + (t.entryPrice * PEAK_TRIGGER_BPS) / BPS && c <= trailStop;
      const expired = state.barCount - t.entryBar >= MAX_HOLD;

      if (hitTp || hitStop || hitTrail || expired) {
        // (4) Delete position entry + set cooldown
        state.positions.delete(sym);
        state.cooldownBars.set(sym, COOLDOWN);
        orders.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: SLIPPAGE_BPS, client_id: s.clientId() });
        state.tradeCount++;
        continue;
      }

      // Update peak
      if (c > t.highPeak) {
        state.positions.set(sym, { ...t, highPeak: c });
      }
    }

    const seatsUsed = state.positions.size;

    // (2) Compute returns (all in bps) for all assets
    const priced = ASSETS.filter((sym) => s.close(sym) !== null);

    const ret6arr = priced.map((sym) => {
      const h = getHistory(sym, 7); // need 7 to get close 6 bars ago + current
      if (h.length < 7) return null;
      return ret(h[h.length - 7]!, h[h.length - 1]!);
    });
    const ret8arr = priced.map((sym) => {
      const h = getHistory(sym, 9);
      if (h.length < 9) return null;
      return ret(h[h.length - 9]!, h[h.length - 1]!);
    });
    const ret24arr = priced.map((sym) => {
      const h = getHistory(sym, 25);
      if (h.length < 25) return null;
      return ret(h[h.length - 25]!, h[h.length - 1]!);
    });

    // Build valid arrays with index mapping
    const valid6 = ret6arr.map((v, i) => v !== null ? { i, v: v! } : null).filter((x): x is { i: number; v: bigint } => x !== null);
    const valid8 = ret8arr.map((v, i) => v !== null ? { i, v: v! } : null).filter((x): x is { i: number; v: bigint } => x !== null);
    const valid24 = ret24arr.map((v, i) => v !== null ? { i, v: v! } : null).filter((x): x is { i: number; v: bigint } => x !== null);

    if (valid6.length > 0 && valid8.length > 0 && valid24.length > 0) {
      // med6 = median of ret6 across all valid assets
      const med6 = median(valid6.map((x) => x.v));
      const med24 = median(valid24.map((x) => x.v));

      // ---- Dip entry logic (per asset) ----
      const seatsLeft = MAX_SEATS - seatsUsed;
      let buysThisBar = 0;
      if (seatsLeft > 0) {
        for (let i = 0; i < priced.length; i++) {
          const sym = priced[i]!;
          if (state.positions.has(sym)) continue;
          // (3) Never order a symbol already ordered this bar
          if (orders.some((o) => o.side === 'buy' && o.symbol === sym)) continue;
          // (3) Stop once buys reach seatsLeft
          if (buysThisBar >= seatsLeft) break;

          const r24 = ret24arr[i] ?? null;
          const r8 = ret8arr[i] ?? null;
          const r6 = ret6arr[i] ?? null;

          const baseNotional = (s.equity * 2450n) / BPS;

          // Deep washout: ret24 <= -520bps
          if (r24 !== null && r24 <= -520n && baseNotional > 0n) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: baseNotional, max_slippage_bps: SLIPPAGE_BPS, client_id: s.clientId() });
            buysThisBar++;
            continue;
          }
          // Shallow washout: ret8 <= -350bps AND med6 > -100bps
          if (r8 !== null && r6 !== null && r8 <= -350n && med6 > -100n && baseNotional > 0n) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: baseNotional, max_slippage_bps: SLIPPAGE_BPS, client_id: s.clientId() });
            buysThisBar++;
          }
        }
      }

      // (1) Leaders: scored bar 6, flat, med6 > 0, buy top4 by ret6
      if (seatsUsed === 0 && state.barCount === 6 && med6 > 0n) {
        const candidates = valid6
          .filter((x) => {
            const sym = priced[x.i]!;
            const cd = state.cooldownBars.get(sym) ?? 0;
            if (cd > 0) return false;
            // (2) No buy orders already placed this bar (leaders take precedence)
            if (orders.some((o) => o.side === 'buy' && o.symbol === sym)) return false;
            return true;
          })
          .sort((a, b) => (a.v < b.v ? 1 : a.v > b.v ? -1 : 0));

        const top4 = candidates.slice(0, 4);
        for (const c of top4) {
          const sym = priced[c.i]!;
          const baseNotional = (s.equity * 2450n) / BPS;
          if (baseNotional > 0n) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: baseNotional, max_slippage_bps: SLIPPAGE_BPS, client_id: s.clientId() });
          }
        }
      }

      // (2) Trend: flat, no buys already placed this bar, med24 > +100bps, buy top2 ret24
      const buysSoFar = orders.filter((o) => o.side === 'buy').length;
      if (seatsUsed === 0 && buysSoFar === 0 && med24 > 100n) {
        const candidates = valid24
          .filter((x) => {
            const sym = priced[x.i]!;
            const cd = state.cooldownBars.get(sym) ?? 0;
            if (cd > 0) return false;
            return true;
          })
          .sort((a, b) => (a.v < b.v ? 1 : a.v > b.v ? -1 : 0));

        const top2 = candidates.slice(0, 2);
        for (const c of top2) {
          const sym = priced[c.i]!;
          const baseNotional = (s.equity * 2450n) / BPS;
          if (baseNotional > 0n) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: baseNotional, max_slippage_bps: SLIPPAGE_BPS, client_id: s.clientId() });
          }
        }
      }
    }

    // (6) Heartbeat from bar 40 if trades < 8
    if (state.barCount >= 40 && state.tradeCount < 8 && !state.positions.has('SOL') && s.close('SOL') !== null) {
      const solNotional = s.cash / 10n;
      if (solNotional > 0n) {
        orders.push({ side: 'buy', symbol: 'SOL', notional_quote_units: solNotional, max_slippage_bps: SLIPPAGE_BPS, client_id: s.clientId() });
      }
    }

    // Register new positions
    for (const o of orders) {
      if (o.side === 'buy' && state.positions.size < MAX_SEATS && !state.positions.has(o.symbol)) {
        const c = s.close(o.symbol)!;
        state.positions.set(o.symbol, {
          entryPrice: c,
          entryBar: state.barCount,
          highPeak: c,
        });
      }
    }

    return orders;
  },
});
