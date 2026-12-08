// Console log plus optional phone alerts through a Discord webhook or an ntfy.sh topic.
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { et } from './time.js';

const STATE_DIR = new URL('../state/', import.meta.url);

export function stamp(t = Date.now()) { const p = et(t); return `${p.date} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}:${String(p.second).padStart(2, '0')} ET`; }

export function makeLog({ quiet = false } = {}) {
  mkdirSync(STATE_DIR, { recursive: true });
  return (msg) => {
    const line = `[${stamp()}] ${msg}`;
    if (!quiet) console.log(line);
    try { appendFileSync(new URL('bot.log', STATE_DIR), line + '\n'); } catch {}
  };
}

// How loudly the phone should ring (ntfy priorities): trades are high; a position that may need you
// (not sold, or no longer watched) is urgent, the loudest; routine news is default.
export function priority(title) {
  if (/^(Could not sell|Partly sold|Still open at the close|Bot stopped)/.test(title)) return 'urgent';
  if (/^(BUYING|SIGNAL|SOLD|EXIT|Filled|Order failed)/.test(title)) return 'high';
  return 'default';
}

// The returned function resolves true when the alert was delivered, false when sending failed, null with no URL.
export function makeNotifier(url, log) {
  return async (title, body = '') => {
    log(`ALERT ${title}${body ? '\n    ' + body.split('\n').join('\n    ') : ''}`);
    if (!url) return null;
    try {
      const host = new URL(url).hostname;
      const req = /discord/.test(host)
        ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: `**${title}**\n${body}`.slice(0, 1990) }) }
        : /ntfy/.test(host)
          ? { headers: { Title: title.replace(/[^\x20-\x7e]/g, ''), Priority: priority(title) }, body }
          : { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: `${title}\n${body}` }) };
      const r = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(10000), ...req });
      if (!r.ok) log(`alert webhook answered ${r.status}`);
      return r.ok;
    } catch (e) { log(`alert webhook failed: ${e.message}`); return false; }
  };
}

// One row per closed trade, so results can be opened in any spreadsheet.
const COLS = ['date', 'mode', 'symbol', 'setup', 'dir', 'contract', 'qty', 'optEntry', 'optExit', 'stockEntry', 'stockExit', 'pnl', 'reason', 'minutes', 'score'];
export function journal(t) {
  mkdirSync(STATE_DIR, { recursive: true });
  const url = new URL('journal.csv', STATE_DIR);
  const head = existsSync(url) ? '' : COLS.join(',') + '\n';
  appendFileSync(url, head + COLS.map((c) => JSON.stringify(t[c] ?? '')).join(',') + '\n');
}
