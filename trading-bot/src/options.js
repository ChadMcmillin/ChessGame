// Option contracts: OCC symbols, Black-Scholes pricing, and picking a contract that fits the budget.
import { etTime, sinceOpen } from './time.js';

// OCC symbol, as Alpaca uses it: root + YYMMDD + C/P + strike x 1000 padded to 8 digits.
export function occ(root, expiry, type, strike) {
  const [y, m, d] = expiry.split('-');
  return `${root}${y.slice(2)}${m}${d}${type === 'put' ? 'P' : 'C'}${String(Math.round(strike * 1000)).padStart(8, '0')}`;
}
export function parseOcc(sym) {
  const x = /^([A-Z.]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(sym || '');
  if (!x) return null;
  return { root: x[1], expiry: `20${x[2]}-${x[3]}-${x[4]}`, type: x[5] === 'C' ? 'call' : 'put', strike: +x[6] / 1000 };
}

// Standard normal CDF (Abramowitz and Stegun 7.1.26, error under 1e-7).
export function ncdf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}
const npdf = (x) => Math.exp(-(x * x) / 2) / Math.sqrt(2 * Math.PI);

// Black-Scholes price and greeks. T in years, sigma annualised. theta is per calendar day.
export function bs(S, K, T, sigma, type, r = 0.04) {
  if (T <= 0 || sigma <= 0) {
    const intrinsic = Math.max(0, type === 'call' ? S - K : K - S);
    return { price: intrinsic, delta: intrinsic > 0 ? (type === 'call' ? 1 : -1) : 0, gamma: 0, theta: 0 };
  }
  const sq = sigma * Math.sqrt(T), d1 = (Math.log(S / K) + (r + sigma * sigma / 2) * T) / sq, d2 = d1 - sq, disc = Math.exp(-r * T);
  const call = type === 'call';
  const price = call ? S * ncdf(d1) - K * disc * ncdf(d2) : K * disc * ncdf(-d2) - S * ncdf(-d1);
  const delta = call ? ncdf(d1) : ncdf(d1) - 1;
  const gamma = npdf(d1) / (S * sq);
  const theta = (-(S * npdf(d1) * sigma) / (2 * Math.sqrt(T)) - (call ? 1 : -1) * r * K * disc * ncdf(call ? d2 : -d2)) / 365;
  return { price, delta, gamma, theta };
}

// Implied volatility from a price, by bisection. Null when the price is below intrinsic value.
export function impliedVol(price, S, K, T, type, r = 0.04) {
  if (!(price > 0) || T <= 0) return null;
  let lo = 0.01, hi = 5;
  if (bs(S, K, T, hi, type, r).price < price || bs(S, K, T, lo, type, r).price > price) return null;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (bs(S, K, T, mid, type, r).price > price) hi = mid; else lo = mid;
  }
  return (lo + hi) / 2;
}

// Years from `now` (ms) until 4 pm ET on the expiry date.
export const yearsTo = (expiry, now) => Math.max(0, (etTime(expiry, '16:00') - now) / (365 * 864e5));

// Price increments: a penny under $3 and a nickel from $3 up, which covers these names' options.
export const tick = (p) => (p < 3 ? 0.01 : 0.05);
export function roundTick(p) { const k = tick(p); return Math.round(Math.round(p / k) * k * 100) / 100; }

// Alpaca chain snapshots (+ optional contract list with open interest) -> flat contract records.
export function normChain(snapshots, contracts = []) {
  const oi = {};
  for (const c of contracts || []) oi[c.symbol] = c.open_interest == null ? null : +c.open_interest;
  const out = [];
  for (const [sym, s] of Object.entries(snapshots || {})) {
    const p = parseOcc(sym);
    if (!p) continue;
    const q = s.latestQuote || {};
    out.push({ symbol: sym, ...p, bid: +q.bp || 0, ask: +q.ap || 0, delta: s.greeks?.delta ?? null, iv: s.impliedVolatility ?? null, oi: oi[sym] ?? null });
  }
  return out;
}

// The nearest expiry at least minDte calendar days out (so it does not expire on the day it is bought)
// and no more than maxDte days out.
export function pickExpiry(expiries, today, minDte, maxDte) {
  const day = (d) => Math.round((Date.parse(d) - Date.parse(today)) / 864e5);
  return [...new Set(expiries)].filter((e) => day(e) >= minDte && day(e) <= maxDte).sort()[0] || null;
}

// Expiry range for a signal at minute m. Symbols in options.sameDay.symbols (SPY and QQQ list contracts
// for every weekday) may use today's expiry (0DTE) until sameDay.lastEntry; everything else, and those
// later in the day, start at minDte.
export function expiryWindow(o, symbol, m) {
  const sd = o.sameDay, same = !!sd?.symbols?.includes(symbol) && m <= sinceOpen(sd.lastEntry);
  return { minDte: same ? 0 : o.minDte, maxDte: o.maxDte, sameDay: same };
}

// Extra exit rules for a contract that expires today: out by sameDay.exitBy, and a shorter leash.
export function sameDayRules(o, expiry, today) {
  return expiry === today && o.sameDay ? { exitBy: sinceOpen(o.sameDay.exitBy), maxHoldMin: o.sameDay.maxHoldMin, sameDay: true } : {};
}

// Choose the contract to buy for a signal: calls for up moves, puts for down moves; liquid (tight
// spread, some open interest); delta in range; and one contract at the mid price must fit the budget.
// Among those, the delta closest to the target, then the tightest spread.
export function pickContract({ dir, spot, chain, maxPremium, maxContracts = 1, o, now }) {
  const type = dir > 0 ? 'call' : 'put';
  const rows = [];
  for (const c of chain) {
    if (c.type !== type || !(c.bid > 0) || !(c.ask >= c.bid)) continue;
    const mid = (c.bid + c.ask) / 2, spreadPct = (c.ask - c.bid) / mid;
    let delta = c.delta;
    if (delta == null && now) { const T = yearsTo(c.expiry, now), iv = c.iv ?? impliedVol(mid, spot, c.strike, T, type); if (iv) delta = bs(spot, c.strike, T, iv, type).delta; }
    if (delta == null) continue;
    rows.push({ ...c, mid, spreadPct, absDelta: Math.abs(delta) });
  }
  const liquid = rows.filter((c) => c.spreadPct <= o.maxSpreadPct && (c.oi == null || c.oi >= o.minOpenInterest));
  const inRange = liquid.filter((c) => c.absDelta >= o.minDelta && c.absDelta <= o.maxDelta);
  const fits = inRange.map((c) => ({ ...c, limit: roundTick(c.mid) })).filter((c) => c.limit * 100 <= maxPremium && c.limit > 0);
  if (!fits.length) {
    if (!rows.length) return { none: 'no quoted contracts' };
    if (!liquid.length) return { none: `no contract with a bid-ask spread under ${Math.round(o.maxSpreadPct * 100)}%` };
    if (!inRange.length) return { none: `no liquid contract with delta ${o.minDelta}–${o.maxDelta}` };
    const cheapest = Math.min(...inRange.map((c) => c.mid * 100));
    return { none: `cheapest suitable contract costs $${cheapest.toFixed(0)}, over the $${maxPremium} limit` };
  }
  fits.sort((a, b) => Math.abs(a.absDelta - o.targetDelta) - Math.abs(b.absDelta - o.targetDelta) || a.spreadPct - b.spreadPct);
  const c = fits[0], qty = Math.max(1, Math.min(maxContracts, Math.floor(maxPremium / (c.limit * 100))));
  return { contract: c, limit: c.limit, qty, cost: Math.round(c.limit * 100 * qty * 100) / 100 };
}

// What the contract might be worth if the stock reaches `price` after `minutes`, holding IV fixed.
export function valueAt(c, price, now, minutes, spot) {
  const T = yearsTo(c.expiry, now), iv = c.iv ?? impliedVol(c.mid ?? (c.bid + c.ask) / 2, spot, c.strike, T, c.type);
  if (!iv) return null;
  return bs(price, c.strike, Math.max(0, T - minutes / (365 * 1440)), iv, c.type).price;
}
