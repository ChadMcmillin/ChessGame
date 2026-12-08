// Plain indicator math. Bars are { t, o, h, l, c, v } (t in ms); intraday bars also carry m (minutes since the open).

export const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// Average true range of daily bars, Wilder's smoothing. Null until there are n + 1 bars.
export function atr(daily, n = 14) {
  if (!daily || daily.length < n + 1) return null;
  const tr = [];
  for (let i = 1; i < daily.length; i++) {
    const b = daily[i], pc = daily[i - 1].c;
    tr.push(Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc)));
  }
  let a = mean(tr.slice(0, n));
  for (let i = n; i < tr.length; i++) a = (a * (n - 1) + tr[i]) / n;
  return a;
}

// Annualised standard deviation of daily log returns over the last n days.
export function realizedVol(daily, n = 20) {
  const c = (daily || []).slice(-(n + 1)).map((b) => b.c);
  if (c.length < n + 1) return null;
  const r = [];
  for (let i = 1; i < c.length; i++) r.push(Math.log(c[i] / c[i - 1]));
  const m = mean(r), v = r.reduce((a, x) => a + (x - m) ** 2, 0) / (r.length - 1);
  return Math.sqrt(v * 252);
}

// Running volume-weighted average price from the first bar given, one value per bar.
export function vwapSeries(bars) {
  let pv = 0, v = 0;
  return bars.map((b) => {
    const tp = (b.h + b.l + b.c) / 3;
    pv += tp * b.v; v += b.v;
    return v > 0 ? pv / v : tp;
  });
}

// Typical volume by minute of the session from past days, so today's volume can be compared with
// what is normal at the same time of day. days: [{ bars, len }] where len is that session's length
// in minutes (390, or 210 on a 1 pm close). Returns per-minute and cumulative averages.
export function volumeProfile(days, len = 390) {
  const sum = new Float64Array(len), n = new Float64Array(len);
  for (const d of days) {
    const per = new Float64Array(len);
    for (const b of d.bars) if (b.m >= 0 && b.m < len) per[b.m] += b.v;
    for (let i = 0; i < Math.min(len, d.len ?? len); i++) { sum[i] += per[i]; n[i]++; }
  }
  const per = Array.from(sum, (s, i) => (n[i] ? s / n[i] : 0));
  const cum = [];
  per.reduce((a, x, i) => (cum[i] = a + x), 0);
  return { per, cum, days: days.length };
}
