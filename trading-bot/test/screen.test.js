import test from 'node:test';
import assert from 'node:assert/strict';
import { rateSymbol, tracked, moveNeeded, screenLines } from '../src/screen.js';
import { bs, occ } from '../src/options.js';
import { etTime } from '../src/time.js';
import { cfg } from './helpers.js';

const now = etTime('2026-12-08', '09:45');
// A made-up chain priced with Black-Scholes: calls and puts within 10% of spot, 4% wide quotes.
function chain(sym, spot, iv, expiry, step = 1) {
  const out = [];
  for (const type of ['call', 'put']) {
    for (let k = Math.ceil(spot * 0.9); k <= spot * 1.1; k += step) {
      const g = bs(spot, k, (etTime(expiry, '16:00') - now) / (365 * 864e5), iv, type);
      if (g.price < 0.02) continue;
      out.push({ symbol: occ(sym, expiry, type, k), root: sym, expiry, type, strike: k, bid: +(g.price * 0.98).toFixed(2), ask: +(g.price * 1.02).toFixed(2), delta: g.delta, iv, oi: 5000 });
    }
  }
  return out;
}

test('screen: a volatile, reasonably priced stock passes', () => {
  const r = rateSymbol({ symbol: 'NVDA', spot: 180, atr: 6, chain: chain('NVDA', 180, 0.5, '2026-12-09'), now, cfg: cfg() });
  assert.equal(r.ok, true, r.why);
  assert.ok(r.sides.call.cost <= 100 && r.sides.put.cost <= 100);
  assert.ok(r.sides.call.delta >= 0.2);
  assert.ok(r.moveAtr < 0.5);
});

test('screen: an expensive stock fails because $100 only buys far out-of-the-money contracts', () => {
  const r = rateSymbol({ symbol: 'META', spot: 640, atr: 15, chain: chain('META', 640, 0.35, '2026-12-11', 5), now, cfg: cfg() });
  assert.equal(r.ok, false);
  assert.match(r.why, /cheapest suitable contract costs \$\d+, over the \$100 limit/);
});

test('screen: a slow stock with pricey options fails because it needs a big move', () => {
  const r = rateSymbol({ symbol: 'SLOW', spot: 50, atr: 0.5, chain: chain('SLOW', 50, 0.6, '2026-12-11', 0.5), now, cfg: cfg() });
  assert.equal(r.ok, false);
  assert.match(r.why, /needs a .* ATR stock move to gain 50%/);
  assert.ok(r.moveAtr > 0.5);
});

test('screen: needed move grows with the gain asked for; tracked list is most responsive first and capped', () => {
  const ch = chain('NVDA', 180, 0.5, '2026-12-09'), k = ch.find((c) => c.type === 'call' && c.strike === 183);
  const mid = { ...k, mid: (k.bid + k.ask) / 2, spreadPct: (k.ask - k.bid) / ((k.bid + k.ask) / 2) };
  const a = moveNeeded(mid, 180, 1, 6, now, { optionGain: 0.25, holdMinutes: 60 }), b = moveNeeded(mid, 180, 1, 6, now, { optionGain: 1, holdMinutes: 60 });
  assert.ok(a > 0 && b > a);
  const rs = [{ symbol: 'A', ok: true, moveAtr: 0.3 }, { symbol: 'B', ok: true, moveAtr: 0.1 }, { symbol: 'C', ok: false, moveAtr: 0.05 }, { symbol: 'D', ok: true, moveAtr: 0.2 }];
  assert.deepEqual(tracked(rs, { maxSymbols: 2 }), ['B', 'D']);
  const lines = screenLines([...rs.map((r) => ({ ...r, sides: {}, why: r.ok ? null : 'test' }))], { ...cfg(), screen: { ...cfg().screen, maxSymbols: 2 } });
  assert.match(lines[1], /^B .*TRACK$/); assert.ok(lines.some((l) => /^C .*skip: test$/.test(l))); assert.ok(lines.some((l) => /^A .*pass \(over maxSymbols\)$/.test(l)));
});
