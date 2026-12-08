// Synthetic market data for tests. These are made-up prices used only to check that the rules do
// what they say; they say nothing about whether the strategy makes money.
import { readFileSync } from 'node:fs';
import { etTime, addDays } from '../src/time.js';

export const cfg = () => JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
export const DATE = '2026-12-08'; // a Tuesday
export const OPEN = etTime(DATE, '09:30');

// 30 prior daily bars around `price` with a true range of `range` each day (so ATR ≈ range).
export function dailyBars(price = 100, range = 2, n = 30) {
  return Array.from({ length: n }, (_, i) => ({ t: etTime(addDays(DATE, i - n), '00:00'), o: price, h: price + range / 2, l: price - range / 2, c: price, v: 1e6 }));
}

// Flat volume profile: `per` shares every minute.
export const flatProfile = (per = 1000, len = 390) => ({ per: Array(len).fill(per), cum: Array.from({ length: len }, (_, i) => per * (i + 1)), days: 10 });

// Minute bars from a list of closes; each bar opens at the previous close. vol: number or function(m).
export function minuteBars(closes, { start = 0, vol = 1000, wick = 0.02, first } = {}) {
  let prev = first ?? closes[0];
  return closes.map((c, i) => {
    const m = start + i, o = prev, v = typeof vol === 'function' ? vol(m) : vol;
    prev = c;
    return { t: OPEN + m * 60000, o, h: Math.max(o, c) + wick, l: Math.min(o, c) - wick, c, v };
  });
}

// A path: linear segments [[m, price], ...] sampled each minute.
export function path(points) {
  const out = [];
  for (let k = 0; k < points.length - 1; k++) {
    const [m0, p0] = points[k], [m1, p1] = points[k + 1];
    for (let m = m0; m < m1; m++) out.push(p0 + ((p1 - p0) * (m - m0)) / (m1 - m0));
  }
  out.push(points.at(-1)[1]);
  return out;
}
