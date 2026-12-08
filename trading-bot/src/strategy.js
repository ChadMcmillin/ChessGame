// The strategy: one trading day at a time. Feed it minute bars as they arrive and ask, after any
// completed minute m, which setups are live. It never looks past minute m, so the backtest and the
// live bot run the same code on the same information.
//
// Setups (each is long calls when it points up, long puts when it points down):
//   orb   Opening-range breakout: the first close beyond the first 15 minutes' high or low, on the
//         right side of VWAP, on above-normal volume, not against SPY/QQQ.
//   vwap  Trend pullback: a stock that has held above (below) VWAP and whose VWAP is rising (falling)
//         dips back to VWAP and turns back with the trend.
//   news  Headline momentum: a strong, company-specific headline in the last 30 minutes that the
//         price has already confirmed (0.25-1 ATR move since) on at least twice normal volume.
// Every candidate gets a stop sized from the stock's daily ATR, a target at `rr` times the risk, and a
// score from 0-100 that ranks it (market direction, volume, news, strength against SPY). The score
// ranks; it is not a probability. The backtest measures how each setup has actually done.
import { atr, realizedVol, vwapSeries, clamp } from './indicators.js';
import { newsFor } from './news.js';
import { etTime, sinceOpen } from './time.js';

export class Day {
  // symbols: what to look for setups in (the morning screen's picks); SPY/QQQ are always read for direction.
  constructor({ date, cfg, daily = {}, profiles = {}, closeMin = 390, symbols = cfg.candidates }) {
    this.date = date; this.cfg = cfg; this.closeMin = closeMin; this.symbols = symbols;
    this.openMs = etTime(date, '09:30');
    this.profiles = profiles;
    this.bars = {}; this.cache = {};
    this.fired = new Set(); this.lastSignal = {};
    this.stat = {};
    for (const [s, d] of Object.entries(daily)) this.stat[s] = { atr: atr(d), prevClose: d.at(-1)?.c ?? null, rv: realizedVol(d) };
  }

  minuteOf(t) { return Math.floor((t - this.openMs) / 60000); }
  tOf(m) { return this.openMs + m * 60000; }

  // Add or update minute bars for a symbol. Extended-hours bars are dropped.
  add(sym, bars) {
    const byM = new Map((this.bars[sym] || []).map((b) => [b.m, b]));
    for (const b of bars) { const m = this.minuteOf(b.t); if (m >= 0 && m < this.closeMin) byM.set(m, { ...b, m }); }
    this.bars[sym] = [...byM.values()].sort((a, b) => a.m - b.m);
    this.cache = {};
  }
  lastMinute(sym) { return this.bars[sym]?.at(-1)?.m ?? -1; }

  // Price at the end of minute mm (the open if mm is before the first bar, e.g. pre-market news).
  priceAt(sym, mm) {
    const bars = this.bars[sym] || [];
    if (!bars.length) return null;
    if (mm < bars[0].m) return bars[0].o;
    let p = bars[0].c;
    for (const b of bars) { if (b.m > mm) break; p = b.c; }
    return p;
  }

  ctx(sym, m) {
    const k = sym + ':' + m;
    if (!(k in this.cache)) this.cache[k] = this.#ctx(sym, m);
    return this.cache[k];
  }

  #ctx(sym, m) {
    const all = this.bars[sym], st = this.stat[sym], S = this.cfg.strategy;
    if (!all?.length || !st?.atr) return null;
    let n = 0;
    while (n < all.length && all[n].m <= m) n++;
    if (!n) return null;
    const bars = n === all.length ? all : all.slice(0, n), last = bars[n - 1], vw = vwapSeries(bars);
    let j = n - 1;
    while (j > 0 && bars[j].m > m - 15) j--;
    let hod = -Infinity, lod = Infinity, cumV = 0, v5 = 0, above = 0, below = 0, k30 = 0, orH = -Infinity, orL = Infinity, orN = 0;
    bars.forEach((b, i) => {
      hod = Math.max(hod, b.h); lod = Math.min(lod, b.l); cumV += b.v;
      if (b.m > m - 5) v5 += b.v;
      if (b.m > m - 30) { k30++; if (b.c > vw[i]) above++; else if (b.c < vw[i]) below++; }
      if (b.m < S.orMinutes) { orH = Math.max(orH, b.h); orL = Math.min(orL, b.l); orN++; }
    });
    const p = this.profiles[sym], top = p ? p.cum.length - 1 : 0, mm = Math.min(m, top);
    let p5 = 0;
    if (p) for (let i = Math.max(0, mm - 4); i <= mm; i++) p5 += p.per[i];
    const recent = bars.slice(-6), open = bars[0].o;
    return {
      symbol: sym, m, price: last.c, last, prev: n > 1 ? bars[n - 2] : null, open,
      atr: st.atr, prevClose: st.prevClose, rv: st.rv, gap: st.prevClose ? (open - st.prevClose) / st.prevClose : 0,
      orReady: m >= S.orMinutes - 1 && orN >= Math.ceil(S.orMinutes / 2), orHigh: orN ? orH : null, orLow: orN ? orL : null,
      vwap: vw[n - 1], vwap15: vw[j], hod, lod,
      rvol: p && p.cum[mm] > 0 ? cumV / p.cum[mm] : null, vol5: p5 > 0 ? v5 / p5 : null,
      above30: k30 ? above / k30 : 0, below30: k30 ? below / k30 : 0,
      low6: Math.min(...recent.map((b) => b.l)), high6: Math.max(...recent.map((b) => b.h)),
      chgOpen: (last.c - open) / open, stale: m - last.m > 3,
    };
  }

  // +1 when SPY and QQQ are both above VWAP and up on the day, -1 when both are below and down, else 0.
  market(m) {
    let up = 0, dn = 0, n = 0;
    for (const s of this.cfg.marketSymbols) {
      const c = this.ctx(s, m);
      if (!c) continue;
      n++;
      if (c.price > c.vwap && c.chgOpen > 0) up++;
      else if (c.price < c.vwap && c.chgOpen < 0) dn++;
    }
    return n && up === n ? 1 : n && dn === n ? -1 : 0;
  }

  orb(c, m) {
    const S = this.cfg.strategy;
    if (!c.orReady || m < S.orMinutes || m > sinceOpen(S.orbUntil) || !c.prev) return null;
    const range = c.orHigh - c.orLow, buf = 0.02 * c.atr;
    if (range > 0.8 * c.atr) return null; // the opening range already spent most of a normal day's move
    if (c.rvol != null && c.rvol < S.minRvol) return null;
    for (const dir of [1, -1]) {
      const lvl = dir > 0 ? c.orHigh : c.orLow, beyond = (c.price - lvl) * dir;
      if (beyond > buf && beyond <= 0.25 * c.atr && (c.prev.c - lvl) * dir <= buf && (c.price - c.vwap) * dir > 0) {
        return {
          setup: 'orb', dir, stop: (c.orHigh + c.orLow) / 2, key: `orb:${c.symbol}:${dir}`,
          why: [`broke the ${S.orMinutes}-minute opening range ${dir > 0 ? 'high' : 'low'} of ${lvl.toFixed(2)}`, `${dir > 0 ? 'above' : 'below'} VWAP (${c.vwap.toFixed(2)})`],
        };
      }
    }
    return null;
  }

  vwapPullback(c, m) {
    if (m < 30 || m > 300 || !c.prev) return null;
    for (const dir of [1, -1]) {
      const held = dir > 0 ? c.above30 : c.below30;
      if (!((c.vwap - c.vwap15) * dir > 0 && held >= 0.7 && (c.price - c.open) * dir > 0)) continue;
      const touched = dir > 0
        ? c.low6 <= c.vwap + 0.1 * c.atr && c.low6 >= c.vwap - 0.15 * c.atr
        : c.high6 >= c.vwap - 0.1 * c.atr && c.high6 <= c.vwap + 0.15 * c.atr;
      const turned = dir > 0 ? c.price > c.prev.h && c.price > c.vwap : c.price < c.prev.l && c.price < c.vwap;
      if (touched && turned) {
        return {
          setup: 'vwap', dir,
          stop: dir > 0 ? Math.min(c.low6, c.vwap) - 0.05 * c.atr : Math.max(c.high6, c.vwap) + 0.05 * c.atr,
          why: [`${dir > 0 ? 'up' : 'down'}trend today: ${dir > 0 ? 'above' : 'below'} a ${dir > 0 ? 'rising' : 'falling'} VWAP ${Math.round(held * 100)}% of the last 30 minutes`, `pulled back to VWAP (${c.vwap.toFixed(2)}) and turned ${dir > 0 ? 'up' : 'down'}`],
        };
      }
    }
    return null;
  }

  newsMove(c, m, ns, now) {
    const S = this.cfg.strategy, n = ns.latest;
    if (!n || Math.abs(ns.score) < S.newsMin) return null;
    const dir = Math.sign(ns.score), age = (now - n.t) / 60000;
    if (Math.sign(n.s) !== dir || age > S.newsMaxAgeMin) return null;
    const at = this.priceAt(c.symbol, this.minuteOf(n.t)), move = ((c.price - at) * dir) / c.atr;
    if (move < 0.25 || move > 1) return null;
    if (c.vol5 != null && c.vol5 < 2) return null;
    return {
      setup: 'news', dir, key: `news:${n.id}:${c.symbol}`,
      stop: dir > 0 ? Math.max(at, c.price - 0.4 * c.atr) : Math.min(at, c.price + 0.4 * c.atr),
      why: [`headline ${Math.round(age)} min ago: "${n.headline}"`, `moved ${move.toFixed(2)} ATR since${c.vol5 ? `, on ${c.vol5.toFixed(1)}× normal volume` : ''}`],
    };
  }

  // Every live setup after minute m, best first. news: scored headlines (see news.js).
  evaluate(m, { news = [], now = this.tOf(m + 1) } = {}) {
    const S = this.cfg.strategy, out = [], mk = this.market(m), spy = this.ctx(this.cfg.marketSymbols[0], m);
    for (const sym of this.symbols) {
      const c = this.ctx(sym, m);
      if (!c || c.stale) continue;
      const ns = newsFor(news, sym, now);
      const found = [S.setups.orb && this.orb(c, m), S.setups.vwap && this.vwapPullback(c, m), S.setups.news && this.newsMove(c, m, ns, now)];
      for (const x of found) if (x) { const r = this.#finish(x, c, m, mk, ns, spy); if (r) out.push(r); }
    }
    return out.sort((a, b) => b.score - a.score);
  }

  #finish(x, c, m, mk, ns, spy) {
    const S = this.cfg.strategy, dir = x.dir, reasons = [...x.why];
    if (this.lastSignal[c.symbol] != null && m - this.lastSignal[c.symbol] < S.cooldownMin) return null;
    if (x.key && this.fired.has(x.key)) return null;
    if ((c.hod - c.lod) / c.atr > S.maxDayRangeAtr) return null; // already moved a full day's range
    const R = clamp(Math.abs(c.price - x.stop), S.minStopAtr * c.atr, S.maxStopAtr * c.atr);
    let score = 50;
    if (mk === dir) { score += 10; reasons.push('SPY and QQQ moving the same way'); }
    else if (mk === -dir) { if (x.setup === 'orb') return null; score -= 15; reasons.push('the market is moving the other way'); }
    if (c.rvol != null) { score += clamp((c.rvol - 1) * 10, -10, 15); reasons.push(`volume ${c.rvol.toFixed(1)}× normal for this time of day`); }
    const nd = ns.score * dir;
    if (nd <= -1) return null; // never trade against a strong, fresh headline
    if (nd > 0.25) {
      score += clamp(nd * 5, 0, 15);
      const h = ns.latest?.headline ?? ns.recent[0]?.headline;
      if (x.setup !== 'news' && h) reasons.push(`news agrees: "${h}"`);
    }
    if (spy && c.symbol !== spy.symbol) {
      const d = (c.chgOpen - spy.chgOpen) * dir * 100;
      if (d > 0.5) { score += 5; reasons.push(`${d.toFixed(1)} points ${dir > 0 ? 'stronger' : 'weaker'} than SPY since the open`); }
      else if (d < -0.5) { score -= 5; reasons.push(`lagging SPY by ${(-d).toFixed(1)} points`); }
    }
    if (ns.earnings) reasons.push('earnings news in the last day: option prices may be inflated');
    return {
      symbol: c.symbol, setup: x.setup, dir, m, price: c.price, stop: c.price - dir * R, target: c.price + dir * S.rr * R, R,
      atr: c.atr, rv: c.rv, score: Math.round(clamp(score, 0, 100)), key: x.key, reasons,
    };
  }

  // Call when a candidate is acted on (or deliberately skipped), so it is not repeated every minute.
  mark(cand) { if (cand.key) this.fired.add(cand.key); this.lastSignal[cand.symbol] = cand.m; }

  // Watchlist snapshot for status lines and the --once scan.
  status(m, news = [], now = this.tOf(m + 1), list = this.symbols) {
    return list.map((sym) => {
      const c = this.ctx(sym, m);
      if (!c) return { symbol: sym };
      const ns = newsFor(news, sym, now);
      return { symbol: sym, price: c.price, chg: c.prevClose ? (c.price - c.prevClose) / c.prevClose : null, atrPct: c.atr / c.price, rvol: c.rvol, vsVwap: (c.price - c.vwap) / c.vwap, news: ns.score, headline: ns.recent[0]?.headline };
    });
  }
}
