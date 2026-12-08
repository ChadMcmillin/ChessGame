import test from 'node:test';
import assert from 'node:assert/strict';
import * as O from '../src/options.js';
import { readFileSync } from 'node:fs';
import { etTime } from '../src/time.js';

test('OCC symbols round-trip', () => {
  const s = O.occ('NVDA', '2026-12-11', 'call', 182.5);
  assert.equal(s, 'NVDA261211C00182500');
  assert.deepEqual(O.parseOcc(s), { root: 'NVDA', expiry: '2026-12-11', type: 'call', strike: 182.5 });
  assert.deepEqual(O.parseOcc('SPY261209P00680000'), { root: 'SPY', expiry: '2026-12-09', type: 'put', strike: 680 });
  assert.equal(O.parseOcc('NVDA'), null);
});

test('Black-Scholes matches a textbook value, put-call parity, and IV inverts it', () => {
  const c = O.bs(100, 100, 1, 0.2, 'call', 0.04), p = O.bs(100, 100, 1, 0.2, 'put', 0.04);
  assert.ok(Math.abs(c.price - 9.925) < 0.01, c.price);
  assert.ok(Math.abs(c.price - p.price - (100 - 100 * Math.exp(-0.04))) < 1e-6);
  assert.ok(c.delta > 0.6 && c.delta < 0.63 && p.delta < 0);
  assert.ok(Math.abs(O.impliedVol(c.price, 100, 100, 1, 'call', 0.04) - 0.2) < 1e-4);
  assert.equal(O.bs(105, 100, 0, 0.3, 'call').price, 5);
});

test('prices round to the option tick', () => {
  assert.equal(O.roundTick(0.874), 0.87);
  assert.equal(O.roundTick(2.996), 3);
  assert.equal(O.roundTick(3.12), 3.1);
  assert.equal(O.roundTick(3.13), 3.15);
});

test('expiry: nearest one at least minDte days out', () => {
  assert.equal(O.pickExpiry(['2026-12-08', '2026-12-09', '2026-12-11', '2026-12-18'], '2026-12-08', 1, 8), '2026-12-09');
  assert.equal(O.pickExpiry(['2026-12-08', '2026-12-18'], '2026-12-08', 1, 8), null);
  assert.equal(O.pickExpiry(['2026-12-08'], '2026-12-08', 0, 8), '2026-12-08');
});

const o = { minDelta: 0.2, maxDelta: 0.6, targetDelta: 0.4, maxSpreadPct: 0.1, minOpenInterest: 100 };
const k = (strike, bid, ask, delta, oi = 1000, type = 'call') => ({ symbol: O.occ('NVDA', '2026-12-11', type, strike), root: 'NVDA', expiry: '2026-12-11', type, strike, bid, ask, delta, iv: 0.5, oi });

test('contract picker: within budget, liquid, delta nearest the target', () => {
  const chain = [k(180, 2.4, 2.5, 0.52), k(182, 1.5, 1.56, 0.42), k(184, 0.9, 0.94, 0.38), k(186, 0.5, 0.7, 0.3), k(188, 0.3, 0.32, 0.18), k(184, 1.0, 1.04, -0.6, 1000, 'put')];
  const r = O.pickContract({ dir: 1, spot: 181, chain, maxPremium: 100, maxContracts: 3, o });
  assert.equal(r.contract.strike, 184); // 182 is closer to 0.40 but costs $153; 186's spread is 33%
  assert.equal(r.limit, 0.92);
  assert.equal(r.qty, 1);
  assert.equal(r.cost, 92);
  const cheap = O.pickContract({ dir: 1, spot: 181, chain: [k(190, 0.21, 0.22, 0.22)], maxPremium: 100, maxContracts: 3, o });
  assert.equal(cheap.qty, 3);
  const none = O.pickContract({ dir: 1, spot: 181, chain: [k(180, 2.4, 2.5, 0.52)], maxPremium: 100, maxContracts: 1, o });
  assert.match(none.none, /costs \$245, over the \$100 limit/);
  assert.match(O.pickContract({ dir: -1, spot: 181, chain: [k(170, 0.4, 0.6, -0.3, 1000, 'put')], maxPremium: 100, o }).none, /spread/);
  assert.match(O.pickContract({ dir: 1, spot: 181, chain: [k(184, 0.9, 0.94, 0.38, 20)], maxPremium: 100, o }).none, /spread under|delta/);
});

test('contract picker estimates delta from price when greeks are missing', () => {
  const now = etTime('2026-12-08', '10:00');
  const T = O.yearsTo('2026-12-11', now), price = O.bs(181, 184, T, 0.5, 'call').price;
  const c = { ...k(184, price - 0.02, price + 0.02, null), iv: null };
  const r = O.pickContract({ dir: 1, spot: 181, chain: [c], maxPremium: 500, maxContracts: 1, o, now });
  assert.ok(r.contract && Math.abs(r.contract.absDelta - O.bs(181, 184, T, 0.5, 'call').delta) < 0.01);
});

test('chain snapshots are flattened with open interest', () => {
  const sym = 'NVDA261211C00184000';
  const rows = O.normChain({ [sym]: { latestQuote: { bp: 0.9, ap: 0.94 }, greeks: { delta: 0.38 }, impliedVolatility: 0.51 } }, [{ symbol: sym, open_interest: '2500' }]);
  assert.deepEqual(rows[0], { symbol: sym, root: 'NVDA', expiry: '2026-12-11', type: 'call', strike: 184, bid: 0.9, ask: 0.94, delta: 0.38, iv: 0.51, oi: 2500 });
});

test('same-day (0DTE) expiries: SPY and QQQ until 13:30, then next day; never for single stocks', () => {
  const o = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8')).options;
  assert.deepEqual(O.expiryWindow(o, 'SPY', 60), { minDte: 0, maxDte: 8, sameDay: true });
  assert.equal(O.expiryWindow(o, 'QQQ', 240).minDte, 0); // 13:30
  assert.equal(O.expiryWindow(o, 'SPY', 241).minDte, 1);
  assert.equal(O.expiryWindow(o, 'NVDA', 60).minDte, 1);
  assert.equal(O.pickExpiry(['2026-12-08', '2026-12-09'], '2026-12-08', 0, 8), '2026-12-08');
  assert.deepEqual(O.sameDayRules(o, '2026-12-08', '2026-12-08'), { exitBy: 330, maxHoldMin: 60, sameDay: true });
  assert.deepEqual(O.sameDayRules(o, '2026-12-09', '2026-12-08'), {});
  assert.deepEqual(O.expiryWindow({ ...o, sameDay: { ...o.sameDay, symbols: [] } }, 'SPY', 60).minDte, 1); // turned off
});
