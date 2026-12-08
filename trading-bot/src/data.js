// Shared data shaping for the live bot and the backtest.
import { volumeProfile } from './indicators.js';
import { normNews, scoreItem } from './news.js';
import { addDays, et, etTime, hm } from './time.js';

// Session length in minutes from an Alpaca calendar row ({ date, open: '09:30', close: '16:00' }).
export const sessionLen = (row) => hm(String(row.close).slice(0, 5)) - 570;

// One symbol's minute bars (oldest first) split by New York date, each bar tagged with m.
export function byDay(bars) {
  const out = new Map();
  let date = null, open = 0, end = -Infinity;
  for (const b of bars) {
    if (b.t >= end) { date = et(b.t).date; open = etTime(date, '09:30'); end = etTime(addDays(date, 1), '00:00'); }
    let list = out.get(date);
    if (!list) out.set(date, (list = []));
    list.push({ ...b, m: Math.floor((b.t - open) / 60000) });
  }
  return out;
}

// Daily bars tagged with their date, so they can be cut off before any day cheaply.
export const tagDaily = (bars) => bars.map((b) => ({ ...b, d: et(b.t).date }));
export function dailyBefore(tagged, date, keep = 80) {
  const out = {};
  for (const [s, list] of Object.entries(tagged)) {
    let i = list.length;
    while (i > 0 && list[i - 1].d >= date) i--;
    out[s] = list.slice(Math.max(0, i - keep), i);
  }
  return out;
}

// Volume-by-minute profiles from past sessions. days: Map date -> bars per symbol; rows: calendar rows to use.
export function profilesFor(daysBySym, rows) {
  const out = {};
  for (const [s, days] of Object.entries(daysBySym)) {
    const used = rows.filter((r) => days.get(r.date)?.length);
    if (used.length) out[s] = volumeProfile(used.map((r) => ({ len: sessionLen(r), bars: days.get(r.date) })));
  }
  return out;
}

export const prepNews = (raw) => raw.map(normNews).filter((n) => n.t).map(scoreItem);

// Merge fresh headlines into a list, newest version of each id wins.
export function mergeNews(list, fresh) {
  const byId = new Map(list.map((n) => [n.id, n]));
  for (const n of fresh) byId.set(n.id, n);
  return [...byId.values()].sort((a, b) => a.t - b.t);
}
