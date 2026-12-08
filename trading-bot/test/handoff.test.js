// Running the day as two processes, the way the GitHub workflow does: the morning run stops at a set
// time with a position still open, and the afternoon run picks it up from the saved state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBot } from '../src/runner.js';
import { priority } from '../src/notify.js';
import { parseJournal, summary } from '../scripts/summary.js';
import { cfg, DATE, OPEN } from './helpers.js';
import { fakeAlpaca } from './fake-alpaca.js';

const iso = (t) => new Date(t).toISOString(), CLOSE = OPEN + 390 * 60000;

function setup(start) {
  const c = cfg(); c.candidates = ['NVDA', 'SPY', 'QQQ'];
  const clock = { t: start }, api = fakeAlpaca(clock), stateDir = pathToFileURL(mkdtempSync(join(tmpdir(), 'tb-')) + '/');
  // A clock that is closed before 9:30 and after 4:00, like the real one.
  api.clock = async () => ({ timestamp: iso(clock.t), is_open: clock.t >= OPEN && clock.t < CLOSE, next_open: iso(clock.t < OPEN ? OPEN : OPEN + 864e5) });
  const make = () => {
    const out = { trades: [], alerts: [], logs: [] };
    out.bot = createBot({
      api, cfg: c, mode: 'paper', now: () => clock.t, wait: async (ms) => { clock.t += ms; }, stateDir,
      journal: (t) => out.trades.push(t), log: (x) => out.logs.push(x), notify: async (title) => out.alerts.push(title), print: () => {},
    });
    return out;
  };
  return { clock, api, make };
}

test('hand-off: the morning run waits for the open, stops at --until with a position open; the afternoon run finishes it', async () => {
  const { clock, api, make } = setup(OPEN - 2 * 3600e3);
  const am = make();
  const ctx = await am.bot.run({ today: true, until: '09:50' });
  assert.ok(clock.t >= OPEN + 20 * 60000 && clock.t < OPEN + 21 * 60000, `stopped at 9:50, not ${iso(clock.t)}`);
  assert.equal(ctx.st.open.length, 1, 'NVDA call bought at 9:46 is still open');
  assert.equal(am.trades.length, 0);
  assert.ok(!am.alerts.some((a) => /^(Day done|Still open)/.test(a)), 'no end-of-day messages from the morning run');
  assert.ok(am.alerts.some((a) => /^Tracking /.test(a)) && am.alerts.some((a) => /^BUYING NVDA CALL/.test(a)));

  const pm = make();
  const ctx2 = await pm.bot.run({ today: true });
  assert.equal(ctx2.st.open.length, 0);
  assert.deepEqual(pm.trades.map((t) => t.symbol), ['NVDA', 'SPY'], 'same two trades as a single all-day run');
  assert.equal(pm.trades[0].reason, 'target');
  assert.equal(ctx2.st.trades, 2, 'the trade count carried over from the morning');
  assert.equal(api.log.filter((o) => o.side === 'buy').length, 2, 'nothing bought twice');
  assert.ok(!pm.alerts.slice(0, 2).some((a) => /^Tracking /.test(a)), 'the restart does not repeat the tracking alert');
  assert.ok(pm.alerts.some((a) => /^Day done/.test(a)));
  assert.ok(clock.t >= CLOSE, 'ran to the close and returned');
});

test('hand-off: a run started after its stop time, or on a day with no session left, exits at once', async () => {
  const late = setup(OPEN + 4 * 3600e3), r1 = late.make();
  assert.equal(await r1.bot.run({ today: true, until: '12:30' }), null);
  assert.match(r1.logs.join('\n'), /past 12:30 ET/);

  const after = setup(CLOSE + 600e3), r2 = after.make(), t0 = after.clock.t;
  assert.equal(await r2.bot.run({ today: true }), null);
  assert.match(r2.logs.join('\n'), /No trading session left today/);
  assert.equal(after.clock.t, t0, 'did not wait for tomorrow');
});

test('phone alerts: trades buzz, an unmanaged position breaks through, the rest is quiet', () => {
  assert.equal(priority('BUYING NVDA CALL 183 @ 0.97'), 'high');
  assert.equal(priority('EXIT SPY261208C00601000 @ 1.97: $126.00'), 'high');
  assert.equal(priority('Could not sell NVDA261209C00183000'), 'urgent');
  assert.equal(priority('Bot stopped with an error'), 'urgent');
  assert.equal(priority('Tracking SPY, QQQ'), 'default');
});

test('run summary: today\'s trades and totals from the journal', () => {
  const cols = ['date', 'mode', 'symbol', 'setup', 'dir', 'contract', 'qty', 'optEntry', 'optExit', 'stockEntry', 'stockExit', 'pnl', 'reason', 'minutes', 'score'];
  const row = (o) => cols.map((c) => JSON.stringify(o[c] ?? '')).join(',');
  const text = [cols.join(','),
    row({ date: '2026-12-07', mode: 'paper', symbol: 'QQQ', setup: 'orb', contract: 'QQQ261207C00500000', qty: 1, optEntry: 0.8, optExit: 0.5, pnl: -30, reason: 'option down 35%', minutes: 12 }),
    row({ date: DATE, mode: 'paper', symbol: 'NVDA', setup: 'orb', contract: 'NVDA261209C00102000', qty: 1, optEntry: 0.7, optExit: 1.25, pnl: 55, reason: 'target', minutes: 41 }),
  ].join('\n') + '\n';
  const rows = parseJournal(text);
  assert.equal(rows.length, 2); assert.equal(rows[1].pnl, 55); assert.equal(rows[1].reason, 'target');
  const md = summary(rows, DATE);
  assert.match(md, /\| paper \| NVDA \| orb \| NVDA261209C00102000 \| 1 \| 0\.70 \| 1\.25 \| \$55\.00 \| target \| 41 \|/);
  assert.doesNotMatch(md.split('### All trades')[0], /QQQ/);
  assert.match(md, /\| paper \| 2 \| 2 \| 50% \| \$25\.00 \| \$12\.50 \| \$55\.00 \| -\$30\.00 \|/);
  assert.match(summary([], DATE), /No trades today[\s\S]*None yet/);
});
