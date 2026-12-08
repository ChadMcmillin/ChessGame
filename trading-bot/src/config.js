// Settings: config.json for the strategy and limits, .env for keys.
import { existsSync, readFileSync } from 'node:fs';

// Minimal .env reader (KEY=value lines; # comments). Real environment variables win.
export function loadEnv(url = new URL('../.env', import.meta.url)) {
  if (!existsSync(url)) return;
  for (const line of readFileSync(url, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

export function loadConfig(path) {
  const cfg = JSON.parse(readFileSync(path ?? new URL('../config.json', import.meta.url), 'utf8'));
  // `candidates` is the pool the morning screen picks from (older configs called it `watchlist`).
  cfg.candidates = (cfg.candidates ?? cfg.watchlist).map((s) => s.toUpperCase());
  delete cfg.watchlist;
  cfg.screen = { enabled: true, optionGain: 0.5, maxMoveAtr: 0.5, holdMinutes: 60, maxSymbols: 10, ...cfg.screen };
  cfg.marketSymbols = cfg.marketSymbols.map((s) => s.toUpperCase());
  return cfg;
}
