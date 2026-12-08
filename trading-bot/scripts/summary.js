#!/usr/bin/env node
// A short Markdown report from state/journal.csv: today's trades and the totals so far.
// The GitHub workflow adds it to each run's page; locally: node scripts/summary.js
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { et } from '../src/time.js';

// The journal writes each value with JSON.stringify, so strings are quoted and numbers are not.
export function parseJournal(text) {
  const lines = text.split('\n').filter((l) => l.trim());
  if (!lines.length) return [];
  const split = (l) => (l.match(/("(?:[^"\\]|\\.)*"|[^,]*)(?:,|$)/g) || []).slice(0, -1).map((c) => c.replace(/,$/, ''));
  const cols = split(lines[0]);
  return lines.slice(1).map((l) => {
    const cells = split(l), row = {};
    cols.forEach((c, i) => { const v = cells[i] ?? ''; try { row[c] = v === '' ? '' : JSON.parse(v); } catch { row[c] = v; } });
    return row;
  });
}

const money = (x) => `${x < 0 ? '-' : ''}$${Math.abs(x).toFixed(2)}`;

export function summary(rows, today) {
  const out = [], day = rows.filter((r) => r.date === today);
  out.push(`### Trades on ${today}`, '');
  if (!day.length) out.push('No trades today.');
  else {
    out.push('| Mode | Symbol | Setup | Contract | Qty | Paid | Sold | P&L | Why it closed | Minutes |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const r of day) out.push(`| ${r.mode} | ${r.symbol} | ${r.setup} | ${r.contract} | ${r.qty} | ${(+r.optEntry).toFixed(2)} | ${(+r.optExit).toFixed(2)} | ${money(+r.pnl)} | ${r.reason} | ${r.minutes} |`);
  }
  out.push('', '### All trades so far', '');
  if (!rows.length) { out.push('None yet.'); return out.join('\n'); }
  out.push('| Mode | Days | Trades | Won | Total P&L | Average | Best | Worst |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const mode of [...new Set(rows.map((r) => r.mode))]) {
    const rs = rows.filter((r) => r.mode === mode), pnl = rs.map((r) => +r.pnl || 0), total = pnl.reduce((a, b) => a + b, 0);
    out.push(`| ${mode} | ${new Set(rs.map((r) => r.date)).size} | ${rs.length} | ${Math.round((100 * pnl.filter((x) => x > 0).length) / rs.length)}% | ${money(total)} | ${money(total / rs.length)} | ${money(Math.max(...pnl))} | ${money(Math.min(...pnl))} |`);
  }
  out.push('', 'Alerts-mode results are tracked on live option quotes without orders; paper results are Alpaca paper fills.');
  return out.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = new URL('../state/journal.csv', import.meta.url);
  console.log(summary(existsSync(file) ? parseJournal(readFileSync(file, 'utf8')) : [], et().date));
}
