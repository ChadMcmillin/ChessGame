// A fake Alpaca for tests: one made-up session (NVDA breaks out of its opening range and climbs to
// 101.6; SPY and QQQ drift up), option quotes priced with Black-Scholes (NVDA 50% IV, SPY 15%,
// QQQ 18%), expiries today, tomorrow and Friday for every symbol, instant fills.
import { bs, occ, yearsTo, parseOcc } from '../src/options.js';
import { addDays, etTime } from '../src/time.js';
import { DATE, OPEN, dailyBars, minuteBars, path } from './helpers.js';

export function fakeAlpaca(clock) {
  const today = {
    NVDA: minuteBars([...path([[0, 100.1], [7, 100.35], [14, 100.15]]), ...path([[15, 100.5], [60, 101.6], [389, 101.6]])], { wick: 0.03, vol: (m) => (m >= 15 ? 3000 : 1500) }),
    SPY: minuteBars(path([[0, 600], [389, 606]]), { wick: 0.01 }),
    QQQ: minuteBars(path([[0, 500], [389, 505]]), { wick: 0.01 }),
  };
  const base = { NVDA: 100, SPY: 600, QQQ: 500 }, iv = { NVDA: 0.5, SPY: 0.15, QQQ: 0.18 }, atrPct = { NVDA: 0.03, SPY: 0.02, QQQ: 0.02 };
  const strikes = (u) => Array.from({ length: 2 * Math.round(base[u] * 0.05) + 1 }, (_, i) => Math.round(base[u] * 0.95) + i);
  const done = (s) => today[s].filter((b) => b.t + 60000 <= clock.t);
  const last = (s) => done(s).at(-1)?.c ?? base[s];
  const weekdays = (a, b) => { const out = []; for (let d = a; d <= b; d = addDays(d, 1)) if (![0, 6].includes(new Date(d + 'T12:00Z').getUTCDay())) out.push({ date: d, open: '09:30', close: '16:00' }); return out; };
  const quote = (sym) => {
    const p = parseOcc(sym), S = last(p.root), g = bs(S, p.strike, yearsTo(p.expiry, clock.t), iv[p.root], p.type), half = Math.max(0.01, g.price * 0.02);
    return { latestQuote: { bp: +Math.max(0, g.price - half).toFixed(2), ap: +(g.price + half).toFixed(2) }, greeks: { delta: g.delta }, impliedVolatility: iv[p.root] };
  };
  const orders = new Map(), log = [];
  return {
    log, orders,
    account: async () => ({ equity: '200', options_buying_power: '200', daytrade_count: 0, options_trading_level: 2 }),
    clock: async () => ({ timestamp: new Date(clock.t).toISOString(), is_open: true, next_open: new Date(clock.t + 864e5).toISOString() }),
    calendar: async (a, b) => weekdays(a, b),
    bars: async (syms, tf, start, end) => {
      const out = {};
      for (const s of syms) {
        if (tf === '1Day') out[s] = dailyBars(base[s], base[s] * atrPct[s]);
        else if (start < OPEN) out[s] = weekdays(addDays(DATE, -20), addDays(DATE, -1)).flatMap((r) => minuteBars(Array(390).fill(base[s]), { vol: 1000 }).map((b) => ({ ...b, t: b.t - OPEN + etTime(r.date, '09:30') })));
        else out[s] = done(s).filter((b) => b.t >= start && b.t <= end);
      }
      return out;
    },
    stockSnapshots: async (syms) => Object.fromEntries(syms.map((s) => [s, { latestTrade: { p: last(s) } }])),
    news: async () => [],
    optionContracts: async (q) => ['2026-12-08', '2026-12-09', '2026-12-11'].filter((e) => e >= q.expiration_date_gte && e <= q.expiration_date_lte)
      .flatMap((e) => (q.type ? [q.type] : ['call', 'put']).flatMap((type) => strikes(q.underlying_symbols).map((k) => ({ symbol: occ(q.underlying_symbols, e, type, k), expiration_date: e, open_interest: '5000' })))),
    optionChain: async (u, q) => Object.fromEntries((q.type ? [q.type] : ['call', 'put']).flatMap((type) => strikes(u).map((k) => occ(u, q.expiration_date, type, k))).map((s) => [s, quote(s)])),
    optionSnapshots: async (syms) => Object.fromEntries(syms.map((s) => [s, quote(s)])),
    placeOrder: async (o) => {
      const id = 'o' + (orders.size + 1), px = o.type === 'limit' ? +o.limit_price : quote(o.symbol).latestQuote.bp;
      const r = { id, ...o, status: 'filled', filled_qty: o.qty, filled_avg_price: String(px), m: Math.floor((clock.t - OPEN) / 60000) };
      orders.set(id, r); log.push(r);
      return r;
    },
    order: async (id) => orders.get(id),
    cancelOrder: async () => null,
    positions: async () => { // what the filled orders add up to
      const q = {};
      for (const o of log) q[o.symbol] = (q[o.symbol] || 0) + (o.side === 'buy' ? 1 : -1) * +o.filled_qty;
      return Object.entries(q).filter(([, n]) => n > 0).map(([symbol, n]) => ({ symbol, qty: String(n), asset_class: 'us_option' }));
    },
  };
}
