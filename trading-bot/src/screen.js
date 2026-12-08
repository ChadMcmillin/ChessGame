// The morning options screen: which candidates are worth tracking today, given the budget?
// A stock makes the cut only when the contract the bot would actually buy (within maxPremiumPerTrade,
// liquid, delta at least minDelta) would gain screen.optionGain (50%) after the bid-ask spread on a
// stock move of no more than screen.maxMoveAtr (half a normal day's range) within screen.holdMinutes.
// Expensive stocks fail because the budget only buys far out-of-the-money contracts; slow ones fail
// because a normal move barely moves the option.
import { pickContract, valueAt } from './options.js';

// Smallest stock move ($) that lifts the contract's value by `gain` plus its spread within `minutes`.
// Infinity when even a 2-ATR move would not do it.
export function moveNeeded(k, spot, dir, atr, now, { optionGain, holdMinutes }) {
  const need = 1 + optionGain + (k.spreadPct || 0), mid = k.mid ?? (k.bid + k.ask) / 2;
  const ratio = (mv) => (valueAt(k, spot + dir * mv, now, holdMinutes, spot) ?? 0) / mid;
  if (!(ratio(2 * atr) >= need)) return Infinity;
  let lo = 0, hi = 2 * atr;
  for (let i = 0; i < 40; i++) { const x = (lo + hi) / 2; if (ratio(x) >= need) hi = x; else lo = x; }
  return hi;
}

// Rate one candidate from its option chain (calls and puts of the expiry the bot would use).
export function rateSymbol({ symbol, spot, atr, chain, now, cfg }) {
  const s = cfg.screen, B = cfg.budget, out = { symbol, spot, atr, atrPct: spot && atr ? atr / spot : null, sides: {} };
  if (!(spot > 0) || !(atr > 0)) return { ...out, ok: false, why: 'no price history' };
  for (const dir of [1, -1]) {
    const side = dir > 0 ? 'call' : 'put';
    const p = pickContract({ dir, spot, chain, maxPremium: B.maxPremiumPerTrade, maxContracts: B.maxContracts, o: cfg.options, now });
    if (p.none) { out.sides[side] = { why: p.none }; continue; }
    const k = p.contract, mv = moveNeeded(k, spot, dir, atr, now, s);
    out.sides[side] = { contract: k.symbol, expiry: k.expiry, cost: Math.round(p.limit * 100), delta: k.absDelta, spread: k.spreadPct, move: mv, moveAtr: mv / atr };
  }
  const sides = Object.values(out.sides), failed = sides.find((x) => x.why);
  out.moveAtr = Math.max(...sides.map((x) => x.moveAtr ?? Infinity));
  out.ok = !failed && out.moveAtr <= s.maxMoveAtr;
  out.why = failed ? failed.why
    : out.ok ? null
    : `the option needs a ${out.moveAtr === Infinity ? 'move of over 2' : out.moveAtr.toFixed(2)} ATR stock move to gain ${Math.round(s.optionGain * 100)}% (limit ${s.maxMoveAtr})`;
  return out;
}

// The symbols to track: those that pass, most responsive first, at most screen.maxSymbols.
export function tracked(ratings, s) {
  return ratings.filter((r) => r.ok).sort((a, b) => a.moveAtr - b.moveAtr).slice(0, s.maxSymbols).map((r) => r.symbol);
}

// One line per candidate, for the log and the screen command.
export function screenLines(ratings, cfg) {
  const s = cfg.screen, keep = new Set(tracked(ratings, s)), money = (x) => `$${x}`, mv = (r) => (Number.isFinite(r.moveAtr) ? r.moveAtr : 99);
  const lines = [`Symbol    Price   ATR%  Call it would buy                 Cost  Delta Spread  Move for +${Math.round(s.optionGain * 100)}% (call / put)   Verdict`];
  for (const r of [...ratings].sort((a, b) => (keep.has(b.symbol) - keep.has(a.symbol)) || mv(a) - mv(b))) {
    const c = r.sides.call, p = r.sides.put, fmtMove = (x) => (x?.moveAtr == null ? '—' : x.moveAtr === Infinity ? '>2 ATR' : `${x.moveAtr.toFixed(2)} ATR`);
    const verdict = keep.has(r.symbol) ? 'TRACK' : r.ok ? 'pass (over maxSymbols)' : `skip: ${r.why}`;
    lines.push(`${r.symbol.padEnd(6)} ${(r.spot ? r.spot.toFixed(2) : '—').padStart(8)} ${(r.atrPct ? (r.atrPct * 100).toFixed(1) + '%' : '—').padStart(6)}  ${(c?.contract || '—').padEnd(22)} ${(c?.cost != null ? money(c.cost) : '').padStart(5)} ${(c?.delta != null ? c.delta.toFixed(2) : '').padStart(6)} ${(c?.spread != null ? (c.spread * 100).toFixed(0) + '%' : '').padStart(6)}  ${(c?.move != null && c.move !== Infinity ? `$${c.move.toFixed(2)} = ` : '').padStart(9)}${fmtMove(c).padEnd(9)} / ${fmtMove(p).padEnd(9)}  ${verdict}`);
  }
  return lines;
}
