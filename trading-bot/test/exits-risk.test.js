import test from 'node:test';
import assert from 'node:assert/strict';
import { checkExit, checkBar, openPos } from '../src/exits.js';
import { entryBlock, newDay, recordClose } from '../src/risk.js';
import { cfg } from './helpers.js';

const ex = cfg().exits;
const pos = () => openPos({ symbol: 'NVDA', setup: 'orb', dir: 1, R: 0.5, price: 100, target: 101 }, 100, 20, { optEntry: 1 });

test('exits: stop, target, breakeven, option stop, end of day, no follow-through', () => {
  const q = (price, extra = {}) => ({ price, optMid: 1, m: 30, closeMin: 390, ...extra });
  assert.equal(checkExit(pos(), q(99.5), ex).exit, 'stop');
  assert.equal(checkExit(pos(), q(101), ex).exit, 'target');
  const p = pos();
  assert.deepEqual(checkExit(p, q(100.6), ex), { exit: null, moved: true });
  assert.equal(p.stop, 100);
  assert.equal(checkExit(p, q(99.99), ex).exit, 'breakeven stop');
  assert.equal(checkExit(pos(), q(100.1, { optMid: 0.64 }), ex).exit, 'option down 35%');
  assert.equal(checkExit(pos(), q(100.1, { m: 375 }), ex).exit, 'end of day');
  assert.equal(checkExit(pos(), q(100.1, { m: 140 }), ex).exit, 'no follow-through');
  assert.equal(checkExit(pos(), q(100.3, { m: 140 }), ex).exit, null);
  const put = openPos({ symbol: 'SPY', setup: 'vwap', dir: -1, R: 1, price: 680, target: 678 }, 680, 40, {});
  assert.equal(put.stop, 681); assert.equal(put.target, 678);
  assert.equal(checkExit(put, q(681.2), ex).exit, 'stop');
  assert.equal(checkExit(put, q(677.9), ex).exit, 'target');
});

test('same-day contracts: out by the cutoff, and a shorter leash', () => {
  const q = (price, m, closeMin = 390) => ({ price, optMid: 1, m, closeMin });
  const p = () => ({ ...pos(), exitBy: 330, maxHoldMin: 60 });
  assert.equal(checkExit(p(), q(100.3, 329), ex).exit, null);
  assert.equal(checkExit(p(), q(100.3, 330), ex).exit, 'same-day expiry cutoff');
  assert.equal(checkExit(p(), q(100.1, 80), ex).exit, 'no follow-through'); // 60 minutes, not 120
  assert.equal(checkExit(p(), q(100.1, 195, 210), ex).exit, 'end of day'); // half day: the earlier exit wins
});

test('backtest bars: the stop wins when a bar spans both levels, and gaps fill at the open', () => {
  const q = { m: 30, closeMin: 390 };
  assert.deepEqual(checkBar(pos(), { o: 100, h: 101.2, l: 99.4, c: 100.5 }, q, ex), { exit: 'stop', price: 99.5 });
  assert.deepEqual(checkBar(pos(), { o: 101.3, h: 101.5, l: 101.2, c: 101.4 }, q, ex), { exit: 'target', price: 101.3 });
  assert.deepEqual(checkBar(pos(), { o: 99, h: 99.2, l: 98.8, c: 99 }, q, ex), { exit: 'stop', price: 99 });
  const p = pos();
  assert.deepEqual(checkBar(p, { o: 100.2, h: 100.55, l: 100.1, c: 100.3 }, q, ex), { exit: null });
  assert.equal(p.stop, 100);
});

test('entry limits for a small account', () => {
  const c = cfg(), base = { cfg: c, m: 30, closeMin: 390, killFile: new URL('file:///nonexistent/STOP') };
  const st = newDay('2026-12-08');
  assert.equal(entryBlock(st, base), null);
  assert.match(entryBlock(st, { ...base, m: 10 }), /entry window/);
  assert.match(entryBlock(st, { ...base, m: 380 }), /entry window/);
  assert.match(entryBlock(st, { ...base, m: 190, closeMin: 210 }), /entry window/); // half day: no entries in the last 30 minutes
  assert.match(entryBlock({ ...st, open: [{}] }, base), /already open/);
  assert.match(entryBlock({ ...st, trades: 2 }, base), /2 trades today/);
  assert.match(entryBlock(st, { ...base, account: { equity: '200', daytrade_count: 3 } }), /pattern-day-trader/);
  assert.equal(entryBlock(st, { ...base, account: { equity: '30000', daytrade_count: 5 } }), null);
  assert.match(entryBlock(st, { ...base, killFile: new URL(import.meta.url) }), /STOP file/);
  const s2 = newDay('2026-12-08');
  recordClose(s2, { pnl: -25 }); recordClose(s2, { pnl: -20 });
  assert.equal(s2.pnl, -45); assert.equal(s2.lossStreak, 2);
  assert.match(entryBlock(s2, base), /daily loss limit/);
  recordClose(s2, { pnl: 50 });
  assert.equal(s2.lossStreak, 0);
});
