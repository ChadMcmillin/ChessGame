// A whole simulated session against a fake Alpaca, on a fake clock: the bot should spot NVDA's
// opening-range breakout, buy an affordable next-day call, and sell it when NVDA reaches the target;
// then take SPY's VWAP pullback with a same-day (0DTE) call and sell that at its target.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBot } from '../src/runner.js';
import { Alpaca } from '../src/alpaca.js';
import { cfg, DATE, OPEN } from './helpers.js';
import { fakeAlpaca } from './fake-alpaca.js';

async function runDay(mode) {
  const c = cfg(); c.candidates = ['NVDA', 'SPY', 'QQQ'];
  const clock = { t: OPEN + 20000 }, api = fakeAlpaca(clock), trades = [], alerts = [];
  const bot = createBot({
    api, cfg: c, mode, now: () => clock.t, wait: async (ms) => { clock.t += ms; },
    stateDir: pathToFileURL(mkdtempSync(join(tmpdir(), 'tb-')) + '/'), journal: (t) => trades.push(t),
    log: () => {}, notify: async (title) => alerts.push(title), print: () => {},
  });
  const ctx = await bot.session(DATE, { date: DATE, open: '09:30', close: '16:00' });
  return { api, trades, alerts, ctx };
}

test('paper mode: NVDA breakout with a next-day call, then SPY with a same-day call', async () => {
  const { api, trades, alerts, ctx } = await runDay('paper');
  assert.equal(trades.length, 2, alerts.join('\n'));
  const t = trades[0];
  assert.equal(t.symbol, 'NVDA'); assert.equal(t.setup, 'orb'); assert.equal(t.dir, 'call'); assert.equal(t.reason, 'target');
  assert.match(t.contract, /^NVDA261209C/); // NVDA is not on the same-day list: today's expiry is skipped
  assert.ok(t.optEntry * 100 * t.qty <= 100, 'within the $100 per-trade limit');
  assert.ok(t.pnl > 0);
  const [buy, sell] = api.log;
  assert.equal(api.log.length, 4);
  assert.deepEqual([buy.side, buy.type, buy.time_in_force, buy.symbol], ['buy', 'limit', 'day', t.contract]);
  assert.equal(buy.m, 16); // decided right after the 9:45 bar closed
  assert.deepEqual([sell.side, sell.type, sell.qty], ['sell', 'limit', buy.qty]);
  const s = trades[1];
  assert.equal(s.symbol, 'SPY'); assert.equal(s.setup, 'vwap');
  assert.match(s.contract, /^SPY261208C/); // same-day expiry, bought before 13:30
  assert.ok(s.optEntry * 100 * s.qty <= 100);
  assert.ok(api.log[3].m < 330, 'sold before the 15:00 same-day cutoff');
  assert.equal(ctx.st.open.length, 0);
  assert.equal(ctx.st.pnl, Math.round((t.pnl + s.pnl) * 100) / 100);
  assert.ok(alerts.some((a) => /^BUYING NVDA CALL/.test(a)) && alerts.some((a) => /^BUYING SPY CALL \d+ 0DTE/.test(a)) && alerts.some((a) => /^Day done/.test(a)));
});

test('alerts mode: same signal, no orders, the trade is tracked on quotes', async () => {
  const { api, trades, alerts } = await runDay('alerts');
  assert.equal(api.log.length, 0);
  assert.equal(trades.length, 2);
  assert.equal(trades[0].mode, 'alerts'); assert.equal(trades[0].reason, 'target');
  assert.ok(alerts.some((a) => /^SIGNAL NVDA CALL/.test(a)) && alerts.some((a) => /^EXIT /.test(a)));
});

test('options screen: retried every 5 minutes while chains fail; every candidate tracked from 9:44 until it works', async () => {
  const c = cfg(); c.candidates = ['NVDA', 'SPY', 'QQQ'];
  const clock = { t: OPEN + 20000 }, api = fakeAlpaca(clock), logs = [], alerts = [];
  const chain = api.optionChain;
  api.optionChain = async (...a) => { if (clock.t < OPEN + 30 * 60000) throw new Error('service unavailable'); return chain(...a); };
  const bot = createBot({
    api, cfg: c, mode: 'alerts', now: () => clock.t, wait: async (ms) => { clock.t += ms; },
    stateDir: pathToFileURL(mkdtempSync(join(tmpdir(), 'tb-')) + '/'), journal: () => {},
    log: (x) => logs.push(x), notify: async (title) => alerts.push(title), print: () => {},
  });
  await bot.session(DATE, { date: DATE, open: '09:30', close: '16:00' });
  const fails = logs.filter((l) => /^options screen failed/.test(l)), at = (l) => { const [h, mm] = /retrying at (\d+):(\d+)/.exec(l).slice(1); return h * 60 + +mm; };
  assert.ok(fails.length >= 4, logs.join('\n'));
  const tries = [9 * 60 + 32, ...fails.map(at)]; // the first try is at 9:32; each failure names the next
  for (let i = 1; i < tries.length; i++) assert.ok(tries[i] - tries[i - 1] <= 5 && tries[i] > tries[i - 1]);
  assert.ok(tries.includes(9 * 60 + 45), 'one retry lands on the first entry minute');
  const fallback = logs.findIndex((l) => /^tracking every candidate/.test(l)), screened = logs.findIndex((l) => /^Options screen at/.test(l));
  assert.ok(fallback > 0 && logs.filter((l) => /^tracking every candidate/.test(l)).length === 1);
  assert.ok(screened > fallback, 'the screen ran once chains loaded again');
  assert.ok(alerts.some((a) => /^Tracking /.test(a)));
});

test('Alpaca client: headers, query, pagination and errors', async () => {
  const calls = [];
  const pages = [
    { bars: { NVDA: [{ t: '2026-12-08T14:30:00Z', o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }] }, next_page_token: 'p2' },
    { bars: { NVDA: [{ t: '2026-12-08T14:31:00Z', o: 1.5, h: 2, l: 1, c: 1.8, v: 5 }], SPY: [] }, next_page_token: null },
  ];
  const api = new Alpaca({
    key: 'k', secret: 's', dataUrl: 'https://data.test', tradeUrl: 'https://trade.test',
    fetchImpl: async (u, init) => { calls.push({ u: String(u), init }); const body = calls.length <= 2 ? pages[calls.length - 1] : { message: 'forbidden' }; return new Response(JSON.stringify(body), { status: calls.length <= 2 ? 200 : 403 }); },
  });
  const bars = await api.bars(['NVDA', 'SPY'], '1Min', Date.parse('2026-12-08T14:30:00Z'), null, 'iex');
  assert.equal(bars.NVDA.length, 2);
  assert.equal(bars.NVDA[1].c, 1.8);
  const u = new URL(calls[0].u);
  assert.equal(u.origin + u.pathname, 'https://data.test/v2/stocks/bars');
  assert.equal(u.searchParams.get('symbols'), 'NVDA,SPY');
  assert.equal(u.searchParams.get('feed'), 'iex');
  assert.equal(new URL(calls[1].u).searchParams.get('page_token'), 'p2');
  assert.equal(calls[0].init.headers['APCA-API-KEY-ID'], 'k');
  await assert.rejects(api.placeOrder({ symbol: 'X' }), (e) => e.status === 403 && /forbidden/.test(e.message));
  assert.equal(calls[2].init.method, 'POST');
  assert.equal(JSON.parse(calls[2].init.body).symbol, 'X');
});
