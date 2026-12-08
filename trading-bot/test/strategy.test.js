import test from 'node:test';
import assert from 'node:assert/strict';
import { Day } from '../src/strategy.js';
import { atr, vwapSeries, volumeProfile, realizedVol } from '../src/indicators.js';
import { scoreItem } from '../src/news.js';
import { cfg, DATE, OPEN, dailyBars, flatProfile, minuteBars, path } from './helpers.js';

const small = () => { const c = cfg(); c.candidates = ['NVDA', 'SPY', 'QQQ']; return c; };
function day(c = small()) {
  const daily = { NVDA: dailyBars(100, 2), SPY: dailyBars(600, 6), QQQ: dailyBars(500, 5) };
  const profiles = { NVDA: flatProfile(1000), SPY: flatProfile(1000), QQQ: flatProfile(1000) };
  return new Day({ date: DATE, cfg: c, daily, profiles });
}
// SPY and QQQ drifting up (or down) all morning.
function market(d, dir = 1, n = 120) {
  d.add('SPY', minuteBars(path([[0, 600], [n - 1, 600 + dir * 3]]), { wick: 0.01 }));
  d.add('QQQ', minuteBars(path([[0, 500], [n - 1, 500 + dir * 2.5]]), { wick: 0.01 }));
}

test('indicators', () => {
  assert.ok(Math.abs(atr(dailyBars(100, 2)) - 2) < 1e-9);
  assert.deepEqual(vwapSeries([{ h: 11, l: 9, c: 10, v: 100 }, { h: 21, l: 19, c: 20, v: 300 }]), [10, 17.5]);
  const p = volumeProfile([{ len: 3, bars: [{ m: 0, v: 10 }, { m: 2, v: 30 }] }, { len: 2, bars: [{ m: 0, v: 20 }, { m: 1, v: 40 }] }], 3);
  assert.deepEqual(p.per, [15, 20, 30]); // minute 2 only counts the full-length day
  assert.deepEqual(p.cum, [15, 35, 65]);
  assert.equal(realizedVol(dailyBars(100, 2)), 0);
});

// NVDA: quiet 15-minute range 100.0-100.4, then a high-volume push through it at 9:46.
function orbDay(c) {
  const d = day(c);
  market(d, 1);
  const closes = [...path([[0, 100.1], [7, 100.35], [14, 100.15]]), 100.5, 100.62, 100.7];
  d.add('NVDA', minuteBars(closes, { wick: 0.03, vol: (m) => (m >= 15 ? 4000 : 1500) }));
  return d;
}

test('opening-range breakout: fires on the first close through the range, sized from ATR', () => {
  const d = orbDay();
  assert.equal(d.evaluate(14).filter((x) => x.symbol === 'NVDA').length, 0); // range not finished; no peeking at 9:45's bar
  const [c] = d.evaluate(15).filter((x) => x.symbol === 'NVDA');
  assert.equal(c.setup, 'orb'); assert.equal(c.dir, 1);
  assert.equal(c.price, 100.5);
  const mid = (d.ctx('NVDA', 15).orHigh + d.ctx('NVDA', 15).orLow) / 2;
  assert.ok(Math.abs(c.R - (100.5 - mid)) < 1e-9);
  assert.ok(Math.abs(c.target - (100.5 + 2 * c.R)) < 1e-9);
  assert.ok(c.score >= 60, `score ${c.score}`);
  assert.ok(c.reasons.some((r) => /SPY and QQQ/.test(r)));
  d.mark(c);
  assert.equal(d.evaluate(16).filter((x) => x.symbol === 'NVDA' && x.setup === 'orb').length, 0); // once a day
});

test('no breakout long while SPY and QQQ are falling, and none against a strong headline', () => {
  const d = day();
  market(d, -1);
  d.add('NVDA', minuteBars([...path([[0, 100.1], [7, 100.35], [14, 100.15]]), 100.5], { wick: 0.03, vol: 3000 }));
  assert.equal(d.evaluate(15).filter((x) => x.symbol === 'NVDA').length, 0);

  const d2 = orbDay();
  const news = [scoreItem({ id: 'n', t: OPEN + 10 * 60000, headline: 'Nvidia downgraded to sell, price target cut', summary: '', symbols: ['NVDA'] })];
  assert.equal(d2.evaluate(15, { news }).filter((x) => x.symbol === 'NVDA').length, 0);
});

test('no breakout when the stock already moved a full day', () => {
  const d = day();
  market(d, 1);
  const closes = [...path([[0, 100], [14, 101.4]]), 102.4];
  d.add('NVDA', minuteBars(closes, { vol: 3000 }));
  assert.equal(d.evaluate(15).filter((x) => x.symbol === 'NVDA').length, 0);
});

test('VWAP pullback in an uptrend', () => {
  const d = day();
  market(d, 1, 200);
  // Climb to 101.2 by 10:30, dip back to VWAP around 100.7, then turn up.
  const closes = path([[0, 100], [60, 101.2], [70, 100.75], [72, 100.72]]);
  closes.push(100.9);
  d.add('NVDA', minuteBars(closes, { wick: 0.02, vol: 1500 }));
  const m = closes.length - 1, x = d.ctx('NVDA', m);
  assert.ok(x.low6 <= x.vwap + 0.2 && x.price > x.vwap, `vwap ${x.vwap} low6 ${x.low6}`);
  const c = d.evaluate(m).find((y) => y.symbol === 'NVDA');
  assert.equal(c?.setup, 'vwap');
  assert.equal(c.dir, 1);
  assert.ok(c.stop < x.vwap);
});

test('news momentum: a fresh specific headline the price confirms on heavy volume', () => {
  const d = day();
  market(d, 0, 120);
  const closes = [...path([[0, 100], [60, 100.1]]), ...path([[61, 100.3], [66, 100.9]]).slice(0)];
  d.add('NVDA', minuteBars(closes, { wick: 0.02, vol: (m) => (m > 60 ? 4000 : 1000) }));
  const news = [scoreItem({ id: 'h1', t: OPEN + 60 * 60000 + 5000, headline: 'Nvidia wins multibillion contract, raises full-year guidance', summary: '', symbols: ['NVDA'] })];
  const m = closes.length - 1, c = d.evaluate(m, { news }).find((y) => y.symbol === 'NVDA' && y.setup === 'news');
  assert.ok(c, 'news setup expected');
  assert.equal(c.dir, 1);
  assert.match(c.reasons[0], /headline 7 min ago/);
  // 45 minutes later the same headline is too old to chase
  assert.equal(d.evaluate(m, { news, now: OPEN + 106 * 60000 }).filter((y) => y.setup === 'news').length, 0);
});
