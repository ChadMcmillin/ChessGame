// Guard rails for a small account. These are checked before every new trade, in every mode.
import { existsSync } from 'node:fs';
import { sinceOpen } from './time.js';

export const KILL_FILE = new URL('../STOP', import.meta.url);

export function newDay(date) { return { date, trades: 0, pnl: 0, lossStreak: 0, open: [], closed: [] }; }

// Why a new trade is not allowed right now, or null when it is.
// account: Alpaca account (optional), for the pattern-day-trader check.
export function entryBlock(st, { cfg, m, closeMin, account, killFile = KILL_FILE }) {
  const B = cfg.budget, W = cfg.entryWindow;
  if (existsSync(killFile)) return 'STOP file present: no new trades (delete trading-bot/STOP to resume)';
  if (st.open.length >= B.maxOpenPositions) return 'a position is already open';
  if (st.trades >= B.maxTradesPerDay) return `already made ${st.trades} trade${st.trades === 1 ? '' : 's'} today (limit ${B.maxTradesPerDay})`;
  if (st.pnl <= -B.dailyLossLimit) return `daily loss limit reached ($${(-st.pnl).toFixed(0)} lost, limit $${B.dailyLossLimit})`;
  if (st.lossStreak >= B.maxConsecutiveLosses) return `${st.lossStreak} losses in a row today: done for the day`;
  if (m < sinceOpen(W.start) || m > Math.min(sinceOpen(W.end), closeMin - 30)) return 'outside the entry window';
  if (account && B.pdtGuard && !(+account.equity >= 25000) && +account.daytrade_count >= 3) {
    return `pattern-day-trader limit: ${account.daytrade_count} day trades in the last 5 sessions under $25k equity`;
  }
  return null;
}

export function recordClose(st, trade) {
  st.pnl = Math.round((st.pnl + trade.pnl) * 100) / 100;
  st.lossStreak = trade.pnl < 0 ? st.lossStreak + 1 : 0;
  st.closed.push(trade);
}
