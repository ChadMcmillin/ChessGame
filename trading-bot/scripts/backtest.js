#!/usr/bin/env node
// Replays past sessions minute by minute through the same strategy, limits and exit rules the bot uses,
// with Alpaca's historical minute bars and news. Only information available at each minute is used.
//
//   node scripts/backtest.js [--days=60] [--end=2026-12-04] [--feed=iex|sip] [--refresh]
//
// The stock side is real: entries fill at the next minute's open, exits at the stop/target levels
// (or the open when price gaps through), and when one minute spans both the stop is assumed.
// The option side is MODELED: Alpaca's free plan has no historical option quotes, so each trade's
// contract is priced with Black-Scholes using the stock's 20-day realised volatility x ivOverRealized,
// the same expiry and delta rules as live, buying at the ask and selling at the bid of an assumed
// spread. Real fills, IV changes and spreads will differ, so read the option dollars as a rough guide
// and the stock-side R multiples as the measured part.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { loadConfig, loadEnv } from '../src/config.js';
import { Alpaca } from '../src/alpaca.js';
import { Day } from '../src/strategy.js';
import { byDay, dailyBefore, mergeNews, prepNews, profilesFor, sessionLen, tagDaily } from '../src/data.js';
import { bs, expiryWindow, occ, pickContract, sameDayRules } from '../src/options.js';
import { rateSymbol, tracked } from '../src/screen.js';
import { checkBar, openPos } from '../src/exits.js';
import { entryBlock, newDay, recordClose } from '../src/risk.js';
import { addDays, clockText, et, etTime } from '../src/time.js';

loadEnv();
const args = process.argv.slice(2), opt = (k) => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const cfg = loadConfig(opt('config'));
const feed = opt('feed') || cfg.feed, nDays = +(opt('days') || 60), refresh = args.includes('--refresh');
const syms = [...new Set([...cfg.candidates, ...cfg.marketSymbols])];
const api = new Alpaca({ key: process.env.ALPACA_KEY_ID, secret: process.env.ALPACA_SECRET_KEY, dataUrl: process.env.ALPACA_DATA_URL, tradeUrl: process.env.ALPACA_TRADE_URL });
const CACHE = new URL('../cache/', import.meta.url), OUT = new URL('../state/', import.meta.url);
mkdirSync(CACHE, { recursive: true }); mkdirSync(OUT, { recursive: true });

async function cached(name, fn) {
  const url = new URL(name, CACHE);
  if (!refresh && existsSync(url)) return JSON.parse(readFileSync(url, 'utf8'));
  const v = await fn();
  writeFileSync(url, JSON.stringify(v));
  return v;
}

// ---------- sessions ----------
const today = et().date, endArg = opt('end');
const cal = await api.calendar(addDays(endArg || today, -Math.ceil(nDays * 1.6) - 60), endArg || today);
const finished = cal.filter((r) => etTime(r.date, String(r.close).slice(0, 5)) + 20 * 60000 < Date.now()); // free data: nothing from the last 15 min
const P = cfg.strategy.profileDays, rows = finished.slice(-(nDays + P));
if (rows.length < P + 1) { console.error('Not enough finished sessions in range.'); process.exit(1); }
const tests = rows.slice(P), first = rows[0].date, last = rows.at(-1).date;
console.log(`Backtest ${tests[0].date} → ${last}: ${tests.length} sessions, ${syms.length} symbols, ${feed} feed`);

// ---------- data (cached under cache/) ----------
const tag = `${feed}-${syms.join('_')}`;
const dailyRaw = await cached(`daily-${tag}-${first}-${last}.json`, () => api.bars(syms, '1Day', etTime(addDays(first, -200), '00:00'), etTime(last, '00:00') + 864e5, feed));
const daily = Object.fromEntries(syms.map((s) => [s, tagDaily(dailyRaw[s] || [])]));
const days = Object.fromEntries(syms.map((s) => [s, new Map()]));
let news = [];
for (let i = 0; i < rows.length; i += 5) {
  const chunk = rows.slice(i, i + 5), a = chunk[0].date, b = chunk.at(-1).date;
  process.stdout.write(`\rLoading minute bars and news ${a} → ${b}…   `);
  const mins = await cached(`min-${tag}-${a}-${b}.json`, () => api.bars(syms, '1Min', etTime(a, '09:30'), etTime(b, '16:00'), feed));
  for (const s of syms) for (const [d, list] of byDay(mins[s] || [])) days[s].set(d, list);
  const raw = await cached(`news-${cfg.candidates.join('_')}-${a}-${b}.json`, () => api.news(cfg.candidates, etTime(addDays(a, -1), '16:00'), etTime(b, '16:00')));
  news = mergeNews(news, prepNews(raw));
}
console.log(`\rLoaded ${news.length} headlines.${' '.repeat(40)}`);

// ---------- option model ----------
const isIndex = (s) => (cfg.indexSymbols || []).includes(s);
const sessionDates = finished.map((r) => r.date);
function modelExpiry(sym, date, m) {
  if (expiryWindow(cfg.options, sym, m).minDte === 0) return date; // same-day (0DTE) symbols list every weekday
  const min = addDays(date, cfg.options.minDte);
  if (isIndex(sym)) { // daily expiries
    const next = sessionDates.find((d) => d >= min);
    if (next) return next;
    let d = min; while ([0, 6].includes(new Date(d + 'T12:00Z').getUTCDay())) d = addDays(d, 1);
    return d;
  }
  let d = min; while (new Date(d + 'T12:00Z').getUTCDay() !== 5) d = addDays(d, 1); // weekly Friday
  return d;
}
const strikeStep = (sym, p) => (isIndex(sym) ? 1 : p < 50 ? 0.5 : p < 250 ? 1 : p < 500 ? 2.5 : 5);
const yearsTo = (expiry, t) => Math.max(0, (etTime(expiry, '16:00') - t) / (365 * 864e5));
function modelChain(sym, dir, S, expiry, t, sigma) {
  const type = dir > 0 ? 'call' : 'put', step = strikeStep(sym, S), half = cfg.backtest.assumedSpreadPct / 2, T = yearsTo(expiry, t), out = [];
  for (let K = Math.ceil((S * 0.9) / step) * step; K <= S * 1.1; K += step) {
    const g = bs(S, K, T, sigma, type), mid = g.price;
    if (mid < 0.02) continue;
    out.push({ symbol: occ(sym, expiry, type, K), root: sym, expiry, type, strike: +K.toFixed(2), bid: mid * (1 - half), ask: mid * (1 + half), delta: g.delta, iv: sigma, oi: null });
  }
  return out;
}

// ---------- replay ----------
const trades = [], E = cfg.exits, B = cfg.budget, half = cfg.backtest.assumedSpreadPct / 2, daysTracked = {};
const sigmaOf = (st) => Math.max(0.12, (st?.rv || 0.3) * cfg.backtest.ivOverRealized);
// The morning options screen on modeled option prices, as of 9:45 (prices up to 9:44 only).
function screenDay(day, date) {
  const t = etTime(date, '09:45');
  const ratings = cfg.candidates.map((sym) => {
    const st = day.stat[sym], spot = day.priceAt(sym, 14);
    if (!st?.atr || !spot) return { symbol: sym, ok: false, moveAtr: Infinity, sides: {} };
    const expiry = modelExpiry(sym, date, 15), sigma = sigmaOf(st);
    return rateSymbol({ symbol: sym, spot, atr: st.atr, chain: [...modelChain(sym, 1, spot, expiry, t, sigma), ...modelChain(sym, -1, spot, expiry, t, sigma)], now: t, cfg });
  });
  return tracked(ratings, cfg.screen);
}
for (let i = 0; i < tests.length; i++) {
  const row = tests[i], date = row.date, prior = rows.slice(i, i + P);
  const prof = profilesFor(days, prior);
  const day = new Day({ date, cfg, daily: dailyBefore(daily, date), profiles: prof, closeMin: sessionLen(row) });
  for (const s of syms) day.add(s, days[s].get(date) || []);
  if (cfg.screen.enabled) { day.symbols = screenDay(day, date); for (const s of day.symbols) daysTracked[s] = (daysTracked[s] || 0) + 1; }
  const from = etTime(addDays(date, -1), '16:00') - 864e5, to = etTime(date, '16:00');
  const dayNews = news.filter((n) => n.t >= from && n.t <= to);
  const barAt = Object.fromEntries(syms.map((s) => [s, new Map((day.bars[s] || []).map((b) => [b.m, b]))]));
  const st = newDay(date);
  let pos = null;
  for (let m = 0; m < day.closeMin; m++) {
    if (pos) {
      const bar = barAt[pos.symbol].get(m);
      const last = m === day.closeMin - 1;
      if (bar || last) {
        const b = bar || { o: day.priceAt(pos.symbol, m), h: day.priceAt(pos.symbol, m), l: day.priceAt(pos.symbol, m), c: day.priceAt(pos.symbol, m) };
        const tEnd = day.tOf(m + 1), mark = (S) => bs(S, pos.k.strike, yearsTo(pos.k.expiry, tEnd), pos.sigma, pos.k.type).price;
        let r = checkBar(pos, b, { m, closeMin: day.closeMin, optMid: mark(b.c) }, E);
        if (!r.exit && last) r = { exit: 'end of day', price: b.c };
        if (r.exit) {
          const optExit = mark(r.price) * (1 - half), pnl = Math.round((optExit - pos.optEntry) * 100 * pos.qty * 100) / 100;
          const tr = { date, symbol: pos.symbol, setup: pos.setup, sameDay: !!pos.sameDay, dir: pos.dir, score: pos.score, in: clockText(pos.m0), out: clockText(m + 1), reason: r.exit, stockEntry: pos.entry, stockExit: r.price, R: ((r.price - pos.entry) * pos.dir) / pos.R, contract: pos.k.symbol, qty: pos.qty, optEntry: pos.optEntry, optExit, pnl };
          trades.push(tr); recordClose(st, tr); st.open = []; pos = null;
        }
      }
    }
    const t = day.tOf(m + 1), cands = day.evaluate(m, { news: dayNews, now: t }).filter((c) => c.score >= cfg.strategy.minScore);
    if (!cands.length) continue;
    const block = entryBlock(st, { cfg, m, closeMin: day.closeMin, killFile: new URL('file:///nonexistent') });
    for (const c of cands) day.mark(c);
    if (block) continue;
    for (const c of cands.slice(0, 3)) {
      const nb = barAt[c.symbol].get(m + 1);
      if (!nb) continue;
      const sigma = sigmaOf(c), expiry = modelExpiry(c.symbol, date, m);
      const p = pickContract({ dir: c.dir, spot: nb.o, chain: modelChain(c.symbol, c.dir, nb.o, expiry, day.tOf(m + 1), sigma), maxPremium: B.maxPremiumPerTrade, maxContracts: B.maxContracts, o: cfg.options });
      if (p.none) continue;
      pos = openPos(c, nb.o, m + 1, { k: p.contract, qty: p.qty, optEntry: p.contract.ask, sigma, score: c.score, ...sameDayRules(cfg.options, expiry, date) });
      st.trades++; st.open = [pos];
      break;
    }
  }
}

// ---------- report ----------
function stats(list) {
  const n = list.length, wins = list.filter((t) => t.pnl > 0).length, gross = (f) => list.filter(f).reduce((a, t) => a + t.pnl, 0);
  const won = gross((t) => t.pnl > 0), lost = -gross((t) => t.pnl <= 0);
  let eq = 0, peak = 0, dd = 0;
  for (const t of list) { eq += t.pnl; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  return {
    trades: n, winRate: n ? wins / n : null, avgR: n ? list.reduce((a, t) => a + t.R, 0) / n : null, stockHitRate: n ? list.filter((t) => t.R > 0).length / n : null,
    pnl: Math.round(eq * 100) / 100, avgPnl: n ? Math.round((eq / n) * 100) / 100 : null, profitFactor: lost > 0 ? won / lost : null, maxDrawdown: Math.round(dd * 100) / 100,
  };
}
const group = (key) => Object.fromEntries([...new Set(trades.map((t) => t[key]))].map((k) => [k, stats(trades.filter((t) => t[key] === k))]));
const summary = { all: stats(trades), bySetup: group('setup'), bySymbol: group('symbol'), byReason: Object.fromEntries([...new Set(trades.map((t) => t.reason))].map((r) => [r, trades.filter((t) => t.reason === r).length])) };
const f = (x, d = 2) => (x == null ? '—' : x.toFixed(d)), pc = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
const line = (name, s) => console.log(`${name.padEnd(10)} ${String(s.trades).padStart(6)} ${pc(s.stockHitRate).padStart(8)} ${f(s.avgR).padStart(7)} ${pc(s.winRate).padStart(8)} ${f(s.avgPnl).padStart(9)} ${f(s.pnl).padStart(10)} ${f(s.profitFactor).padStart(7)} ${f(s.maxDrawdown).padStart(9)}`);
console.log(`\n${'Group'.padEnd(10)} ${'Trades'.padStart(6)} ${'Stock+'.padStart(8)} ${'Avg R'.padStart(7)} ${'Opt win'.padStart(8)} ${'Avg $'.padStart(9)} ${'Total $'.padStart(10)} ${'PF'.padStart(7)} ${'Max DD $'.padStart(9)}`);
line('All', summary.all);
for (const [k, s] of Object.entries(summary.bySetup)) line(k, s);
console.log('');
for (const [k, s] of Object.entries(summary.bySymbol).sort((a, b) => b[1].trades - a[1].trades)) line(k, s);
if (cfg.screen.enabled) console.log(`\nDays each stock passed the options screen (of ${tests.length}): ${cfg.candidates.map((s) => `${s} ${daysTracked[s] || 0}`).join(', ')}`);
console.log(`\nExits: ${Object.entries(summary.byReason).map(([k, v]) => `${k} ${v}`).join(', ')}`);
console.log('Stock+ = stock moved the right way; Avg R = stock move in units of the stop distance (measured).');
console.log('Opt win, $ columns = modeled option results (Black-Scholes, realised vol as IV, full spread paid). Not real fills.');
writeFileSync(new URL('backtest.json', OUT), JSON.stringify({ ran: new Date().toISOString(), from: tests[0].date, to: last, feed, config: cfg, summary, trades }, null, 1));
console.log(`Trades written to trading-bot/state/backtest.json`);
