// Exit rules, shared by the live bot and the backtest. Stops and targets are on the stock's price,
// which is steadier than an option quote; the option's own loss is a backstop.
//   stop         stock back through the stop (moved to the entry price once the trade is 1R ahead)
//   target       stock reaches entry + rr x risk
//   option stop  the option has lost optionStopPct of what was paid (theta or an IV drop)
//   end of day   flat 15 minutes before the close: no overnight holds
//   same-day expiry   a contract expiring today is sold by options.sameDay.exitBy (pos.exitBy)
//   no follow-through   after maxHoldMin (shorter for same-day contracts), a trade that never got
//                minProgressR ahead is closed

export function openPos(cand, fill, m, extra = {}) {
  const { dir, R } = cand;
  return { symbol: cand.symbol, setup: cand.setup, dir, R, entry: fill, stop: fill - dir * R, target: fill + dir * (Math.abs(cand.target - cand.price) || 2 * R), m0: m, be: false, ...extra };
}

// q: { price, optMid, m, closeMin }. Mutates pos.stop when it moves to breakeven (returns moved: true).
export function checkExit(pos, q, ex) {
  const dir = pos.dir, moveR = ((q.price - pos.entry) * dir) / pos.R;
  let moved = false;
  if (!pos.be && moveR >= ex.breakevenAtR) { pos.be = true; pos.stop = pos.entry; moved = true; }
  if ((q.price - pos.stop) * dir <= 0) return { exit: pos.be ? 'breakeven stop' : 'stop', moved };
  if ((q.price - pos.target) * dir >= 0) return { exit: 'target', moved };
  if (q.optMid != null && pos.optEntry > 0 && q.optMid <= pos.optEntry * (1 - ex.optionStopPct)) return { exit: `option down ${Math.round(ex.optionStopPct * 100)}%`, moved };
  const eod = q.closeMin - ex.flatMinutesBeforeClose;
  if (pos.exitBy != null && pos.exitBy < eod && q.m >= pos.exitBy) return { exit: 'same-day expiry cutoff', moved };
  if (q.m >= eod) return { exit: 'end of day', moved };
  if (q.m - pos.m0 >= (pos.maxHoldMin ?? ex.maxHoldMin) && moveR < ex.minProgressR) return { exit: 'no follow-through', moved };
  return { exit: null, moved };
}

// Backtest version on a one-minute bar. When the stop and target are both inside one bar we cannot
// know which came first, so the stop is assumed (the cautious choice). Gaps through a level fill at the open.
export function checkBar(pos, bar, q, ex) {
  const dir = pos.dir, adverse = dir > 0 ? bar.l : bar.h, favorable = dir > 0 ? bar.h : bar.l;
  if ((adverse - pos.stop) * dir <= 0) return { exit: pos.be ? 'breakeven stop' : 'stop', price: (bar.o - pos.stop) * dir <= 0 ? bar.o : pos.stop };
  if ((favorable - pos.target) * dir >= 0) return { exit: 'target', price: (bar.o - pos.target) * dir >= 0 ? bar.o : pos.target };
  if (!pos.be && ((favorable - pos.entry) * dir) / pos.R >= ex.breakevenAtR) { pos.be = true; pos.stop = pos.entry; }
  const r = checkExit(pos, { ...q, price: bar.c }, ex);
  return r.exit ? { exit: r.exit, price: bar.c } : { exit: null };
}
