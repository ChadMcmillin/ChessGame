// New York time helpers. The market runs on Eastern time, so every rule in the bot is written in ET.
// "m" throughout the bot is minutes since the 9:30 open: the 9:30 bar is m = 0, the 15:59 bar is m = 389.

const fmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

// Wall-clock parts in New York for an instant (ms or Date).
export function et(t = Date.now()) {
  const p = {};
  for (const x of fmt.formatToParts(new Date(t))) p[x.type] = x.value;
  const hour = +p.hour % 24;
  return { date: `${p.year}-${p.month}-${p.day}`, hour, minute: +p.minute, second: +p.second, mod: hour * 60 + +p.minute };
}

// The instant of a New York wall-clock time, e.g. etTime('2026-12-08', '09:30'). Handles daylight saving.
export function etTime(date, hhmm) {
  const [y, mo, d] = date.split('-').map(Number), [h, mi] = hhmm.split(':').map(Number);
  for (const off of [4, 5]) {
    const t = Date.UTC(y, mo - 1, d, h + off, mi), p = et(t);
    if (p.date === date && p.mod === h * 60 + mi) return t;
  }
  return Date.UTC(y, mo - 1, d, h + 5, mi);
}

export const hm = (s) => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
// Minutes since the open for a clock time such as '15:45'.
export const sinceOpen = (s) => hm(s) - 570;
export const addDays = (date, n) => new Date(Date.parse(date + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
export const clockText = (m) => { const t = 570 + m; return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
