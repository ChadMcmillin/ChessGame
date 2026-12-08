// The bot itself. During market hours it wakes once a minute, pulls the new minute bars and headlines,
// manages any open position, and looks for a new setup. Modes:
//   alerts  no orders: sends the trade plan and tracks it on live option quotes, so you can judge it
//   paper   places the orders in your Alpaca paper account (fake money, real quotes)
//   live    places real orders (needs ALPACA_LIVE=yes and --confirm-live)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Day } from './strategy.js';
import { byDay, dailyBefore, mergeNews, prepNews, profilesFor, sessionLen, tagDaily } from './data.js';
import { expiryWindow, normChain, parseOcc, pickContract, pickExpiry, sameDayRules, valueAt } from './options.js';
import { checkExit, openPos } from './exits.js';
import { entryBlock, newDay, recordClose } from './risk.js';
import { journal as writeJournal, stamp } from './notify.js';
import { rateSymbol, screenLines, tracked } from './screen.js';
import { atr } from './indicators.js';
import { addDays, clockText, et, etTime, sinceOpen, sleep } from './time.js';

export const SETUP_NAMES = { orb: 'opening-range breakout', vwap: 'VWAP pullback', news: 'news momentum' };
export const describe = (c) => `${c.symbol} ${c.dir > 0 ? 'up' : 'down'} (${SETUP_NAMES[c.setup]}, score ${c.score})`;
const FINAL = new Set(['filled', 'canceled', 'expired', 'rejected', 'done_for_day', 'replaced']);
const money = (x) => `${x < 0 ? '-' : ''}$${Math.abs(x).toFixed(2)}`;
const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(0)}%`;
const num = (x) => (x == null || x === '' || !isFinite(+x) ? null : +x);

export function createBot({
  api, cfg, mode = 'alerts', log = console.log, notify = async () => {}, now = Date.now, wait = sleep,
  stateDir = new URL('../state/', import.meta.url), journal = writeJournal, print = console.log,
}) {
  const syms = [...new Set([...cfg.candidates, ...cfg.marketSymbols])];
  const trading = mode === 'paper' || mode === 'live';
  const stateUrl = new URL(`state-${mode}.json`, stateDir);

  // ---------- state (survives restarts) ----------
  function loadState(date) {
    let s = null;
    try { s = JSON.parse(readFileSync(stateUrl, 'utf8')); } catch {}
    if (s?.date === date) return s;
    const st = newDay(date);
    // A position left over from an earlier day (an exit that failed): close it at the first check unless it
    // is working. A contract that has already expired cannot be managed any more.
    for (const p of s?.open || []) {
      const exp = parseOcc(p.contract)?.expiry;
      if (exp && exp < date) log(`${p.contract} expired on ${exp} while still in the bot's book: check it in Alpaca`);
      else st.open.push({ ...p, m0: -10000, carried: true });
    }
    return st;
  }
  function saveState(st) { mkdirSync(stateDir, { recursive: true }); writeFileSync(stateUrl, JSON.stringify(st, null, 1)); }

  let account = null, accountAt = -Infinity;
  async function getAccount(force = false) {
    if (force || now() - accountAt > 5 * 60000) {
      try { account = await api.account(); accountAt = now(); } catch (e) { log(`account check failed: ${e.message}`); }
    }
    return account;
  }

  // ---------- data ----------
  async function prepareDay(date, row, until) {
    const cal = await api.calendar(addDays(date, -45), addDays(date, -1));
    const prior = cal.filter((r) => r.date < date).slice(-cfg.strategy.profileDays);
    const daily = await api.bars(syms, '1Day', etTime(addDays(date, -120), '00:00'), etTime(date, '00:00'), cfg.feed);
    const tagged = Object.fromEntries(syms.map((s) => [s, tagDaily(daily[s] || [])]));
    const hist = prior.length ? await api.bars(syms, '1Min', etTime(prior[0].date, '09:30'), etTime(prior.at(-1).date, '16:00'), cfg.feed) : {};
    const days = Object.fromEntries(syms.map((s) => [s, byDay(hist[s] || [])]));
    // With the screen on, nothing is tracked until it has run on live option quotes (9:31).
    const day = new Day({ date, cfg, daily: dailyBefore(tagged, date), profiles: profilesFor(days, prior), closeMin: sessionLen(row), symbols: cfg.screen.enabled ? [] : [...cfg.candidates] });
    const missing = syms.filter((s) => !day.stat[s]?.atr);
    if (missing.length) log(`not enough daily history for ${missing.join(', ')}: they are skipped today`);
    const ctx = { day, date, news: [], newsSince: etTime(prior.at(-1)?.date ?? addDays(date, -1), '16:00') };
    await refresh(ctx, until);
    return ctx;
  }

  async function refresh(ctx, until = now()) {
    const { day } = ctx, from = Math.max(0, Math.min(...syms.map((s) => day.lastMinute(s))));
    const got = await api.bars(syms, '1Min', day.tOf(from), until, cfg.feed);
    for (const [s, list] of Object.entries(got)) day.add(s, list);
    try {
      ctx.news = mergeNews(ctx.news, prepNews(await api.news(cfg.candidates, ctx.newsSince, until)));
      ctx.newsSince = Math.max(ctx.newsSince, until - 10 * 60000); // overlap: stories can be indexed late
    } catch (e) { log(`news check failed: ${e.message}`); }
  }

  async function stockPrices(list, day, m) {
    const out = {};
    try {
      const snap = await api.stockSnapshots([...new Set(list)], cfg.feed);
      for (const [s, v] of Object.entries(snap || {})) if (v?.latestTrade?.p) out[s] = +v.latestTrade.p;
    } catch (e) { log(`price check failed: ${e.message}`); }
    for (const s of list) out[s] ??= day.priceAt(s, m);
    return out;
  }

  async function optQuote(sym) {
    try {
      const q = (await api.optionSnapshots([sym], cfg.optionsFeed))?.[sym]?.latestQuote;
      if (!q) return null;
      const bid = +q.bp || 0, ask = +q.ap || 0;
      return { bid, ask, mid: bid > 0 && ask >= bid ? (bid + ask) / 2 : null };
    } catch (e) { log(`option quote failed for ${sym}: ${e.message}`); return null; }
  }

  // Option chain (one type, or calls and puts) for the expiry the bot would use for this symbol at minute m.
  async function loadChain(symbol, spot, date, m, type) {
    const w = expiryWindow(cfg.options, symbol, m), lo = (spot * 0.9).toFixed(2), hi = (spot * 1.1).toFixed(2);
    const contracts = await api.optionContracts({
      underlying_symbols: symbol, status: 'active', type, strike_price_gte: lo, strike_price_lte: hi,
      expiration_date_gte: addDays(date, w.minDte), expiration_date_lte: addDays(date, w.maxDte),
    });
    const exp = pickExpiry(contracts.map((k) => k.expiration_date), date, w.minDte, w.maxDte);
    if (!exp) return { none: `no ${type ? type + 's' : 'options'} listed ${w.minDte}-${w.maxDte} days out` };
    const snaps = await api.optionChain(symbol, { feed: cfg.optionsFeed, type, expiration_date: exp, strike_price_gte: lo, strike_price_lte: hi });
    return { exp, chain: normChain(snaps, contracts.filter((k) => k.expiration_date === exp)) };
  }

  async function chooseContract(ctx, c) {
    const r = await loadChain(c.symbol, c.price, ctx.date, c.m, c.dir > 0 ? 'call' : 'put');
    if (r.none) return r;
    const acct = trading ? await getAccount() : null;
    const cash = acct ? num(acct.options_buying_power) ?? num(acct.buying_power) ?? num(acct.cash) : null;
    const maxPremium = Math.min(cfg.budget.maxPremiumPerTrade, cash ?? Infinity);
    return pickContract({ dir: c.dir, spot: c.price, chain: r.chain, maxPremium, maxContracts: cfg.budget.maxContracts, o: cfg.options, now: now() });
  }

  // ---------- the options screen (see screen.js) ----------
  async function runScreen(date, m, stat, prices) {
    const t = now(), out = [];
    for (const sym of cfg.candidates) {
      const spot = prices[sym], a = stat[sym]?.atr, base = { symbol: sym, spot, atr: a, atrPct: spot && a ? a / spot : null, ok: false, sides: {}, moveAtr: Infinity };
      if (!(spot > 0) || !(a > 0)) { out.push({ ...base, why: 'no price history' }); continue; }
      try {
        const r = await loadChain(sym, spot, date, m);
        out.push(r.none ? { ...base, why: r.none } : rateSymbol({ symbol: sym, spot, atr: a, chain: r.chain, now: t, cfg }));
      } catch (e) { out.push({ ...base, why: `option chain failed: ${e.message}`, error: true }); }
    }
    return out;
  }
  const screenTimes = () => [1, ...(cfg.options.sameDay?.symbols?.length ? [sinceOpen(cfg.options.sameDay.lastEntry) + 1] : [])];
  const screenDue = (ctx, m) => cfg.screen.enabled && m >= (ctx.screenRetryAt ?? 0) && screenTimes().some((x) => m >= x && (ctx.screenedAt ?? -1) < x);

  async function screenStep(ctx, m) {
    const prices = await stockPrices(cfg.candidates, ctx.day, m), ratings = await runScreen(ctx.date, m, ctx.day.stat, prices);
    if (ratings.filter((r) => r.error).length <= ratings.length / 2) {
      const keep = tracked(ratings, cfg.screen);
      ctx.day.symbols = keep; ctx.screenedAt = m; ctx.screenRetryAt = null;
      log(`Options screen at ${clockText(m + 1)}:`);
      for (const l of screenLines(ratings, cfg)) log('  ' + l);
      const changed = keep.join() !== ctx.st?.tracked?.join(); // kept in the saved state, so a restart doesn't repeat it
      if (ctx.st) ctx.st.tracked = keep;
      if (changed) {
        const skipped = ratings.filter((r) => !keep.includes(r.symbol)).map((r) => `${r.symbol} (${r.why || 'over maxSymbols'})`);
        await notify(`Tracking ${keep.length ? keep.join(', ') : 'nothing'}`, `Options that move enough for a $${cfg.budget.maxPremiumPerTrade} trade.${skipped.length ? ' Skipped: ' + skipped.join('; ') + '.' : ''}`);
      }
      return;
    }
    screenFailed(ctx, m, 'most option chains could not be loaded');
  }

  // A failed screen is retried every 5 minutes. If it still hasn't worked by the first entry time, the
  // bot tracks every candidate rather than none (each trade still has to pass the contract checks).
  function screenFailed(ctx, m, why) {
    const entry = sinceOpen(cfg.entryWindow.start) - 1; // the tick that decides the first possible entry
    ctx.screenRetryAt = ctx.screenedAt == null && m < entry ? Math.min(m + 5, entry) : m + 5;
    log(`options screen failed: ${why}; retrying at ${clockText(ctx.screenRetryAt + 1)}`);
    if (ctx.screenedAt == null && !ctx.screenFallback && m >= entry) {
      ctx.day.symbols = [...cfg.candidates]; ctx.screenFallback = true;
      log('tracking every candidate until the screen works; each trade still has to pass the budget and contract checks');
    }
  }

  // The screen outside a live session (the --screen command, and the closed-market scan): today's
  // session if the market is open, otherwise the next one, with the latest quotes available.
  async function previewScreen() {
    const clock = await api.clock(), open = clock.is_open, date = et(open ? Date.parse(clock.timestamp) : Date.parse(clock.next_open)).date;
    const m = open ? Math.floor((now() - etTime(date, '09:30')) / 60000) - 1 : 0;
    const daily = await api.bars(cfg.candidates, '1Day', etTime(addDays(date, -120), '00:00'), etTime(date, '00:00'), cfg.feed);
    const tagged = dailyBefore(Object.fromEntries(cfg.candidates.map((s) => [s, tagDaily(daily[s] || [])])), date);
    const stat = Object.fromEntries(cfg.candidates.map((s) => [s, { atr: atr(tagged[s]) }]));
    const prices = {};
    try { for (const [s, v] of Object.entries((await api.stockSnapshots(cfg.candidates, cfg.feed)) || {})) prices[s] = +v?.latestTrade?.p || null; } catch (e) { log(`price check failed: ${e.message}`); }
    for (const s of cfg.candidates) prices[s] ??= tagged[s]?.at(-1)?.c ?? null;
    const ratings = await runScreen(date, m, stat, prices), S = cfg.screen;
    print(`\nOptions screen for ${date}${open ? '' : ' (latest quotes before the open; the bot reruns it at 9:32 on live quotes)'}.`);
    print(`Keeps stocks where the contract a $${cfg.budget.maxPremiumPerTrade} trade buys would gain ${Math.round(S.optionGain * 100)}% (after the spread) on a stock move of at most ${S.maxMoveAtr} ATR within ${S.holdMinutes} minutes.\n`);
    for (const l of screenLines(ratings, cfg)) print(l);
    return tracked(ratings, S);
  }

  // ---------- orders ----------
  async function settle(o, ms) {
    const end = now() + ms;
    while (!FINAL.has(o.status) && now() < end) { await wait(3000); o = await api.order(o.id); }
    if (!FINAL.has(o.status)) {
      try { await api.cancelOrder(o.id); } catch (e) { log(`cancel failed: ${e.message}`); }
      for (let i = 0; i < 10 && !FINAL.has(o.status); i++) { await wait(1000); o = await api.order(o.id); }
      if (!FINAL.has(o.status)) log(`order ${o.id} still ${o.status} after cancelling: check it in Alpaca`);
    }
    return { id: o.id, qty: +o.filled_qty || 0, price: +o.filled_avg_price || 0, status: o.status };
  }
  const coid = (tag) => `tb-${tag}-${now()}-${Math.random().toString(36).slice(2, 7)}`;

  async function buy(symbol, qty, limit) {
    const o = await api.placeOrder({ symbol, qty: String(qty), side: 'buy', type: 'limit', time_in_force: 'day', limit_price: limit.toFixed(2), client_order_id: coid('in') });
    return settle(o, 45000);
  }

  // Sell at the bid (re-quoted each try); the last try is a market order so a stop is never left hanging.
  async function sell(pos) {
    let left = pos.qty, got = 0, value = 0;
    for (let i = 0; i < 4 && left > 0; i++) {
      const q = await optQuote(pos.contract), market = i === 3 || !(q?.bid > 0);
      const body = { symbol: pos.contract, qty: String(left), side: 'sell', type: market ? 'market' : 'limit', time_in_force: 'day', client_order_id: coid('out') };
      if (!market) body.limit_price = q.bid.toFixed(2);
      let o;
      try { o = await api.placeOrder(body); } catch (e) { log(`sell order failed: ${e.message}`); await wait(2000); continue; }
      const f = await settle(o, market ? 30000 : 15000);
      got += f.qty; value += f.qty * f.price; left -= f.qty;
    }
    return { qty: got, avg: got ? value / got : 0, left };
  }

  // Drop positions the broker no longer holds (closed by hand). Positions the bot did not open are left alone.
  async function reconcile(ctx) {
    let held;
    try { held = await api.positions(); } catch (e) { log(`positions check failed: ${e.message}`); return; }
    const have = new Set(held.map((p) => p.symbol));
    ctx.st.open = ctx.st.open.filter((p) => {
      if (have.has(p.contract)) return true;
      log(`${p.contract} is no longer held at Alpaca: removed from the bot's book`);
      return false;
    });
    const mine = new Set(ctx.st.open.map((p) => p.contract)), other = held.filter((p) => !mine.has(p.symbol));
    if (other.length) log(`not managing positions the bot did not open: ${other.map((p) => p.symbol).join(', ')}`);
  }

  // ---------- trading logic ----------
  async function enter(ctx, c, m) {
    let pick;
    try { pick = await chooseContract(ctx, c); } catch (e) { log(`${describe(c)}: option chain failed: ${e.message}`); return false; }
    if (pick.none) { log(`${describe(c)}: no trade, ${pick.none}`); return false; }
    const k = pick.contract, t = now(), sd = sameDayRules(cfg.options, k.expiry, ctx.date);
    const outBy = Math.min(ctx.day.closeMin - cfg.exits.flatMinutesBeforeClose, sd.exitBy ?? Infinity);
    const up = valueAt(k, c.target, t, sd.sameDay ? 30 : 60, c.price), down = valueAt(k, c.stop, t, sd.sameDay ? 15 : 30, c.price);
    const plan = [
      `${SETUP_NAMES[c.setup]}, score ${c.score}/100: ${c.reasons.join('; ')}.`,
      `Stock ${c.price.toFixed(2)} · stop ${c.stop.toFixed(2)} · target ${c.target.toFixed(2)} · out by ${clockText(outBy)} ET at the latest.`,
      `${pick.qty} × ${k.symbol} (${k.type} ${k.strike}, expires ${sd.sameDay ? 'TODAY' : k.expiry}, delta ${k.absDelta.toFixed(2)}, bid ${k.bid.toFixed(2)} / ask ${k.ask.toFixed(2)}) limit ${pick.limit.toFixed(2)} = ${money(pick.cost)}.`,
      ...(sd.sameDay ? [`Same-day contract: it loses value fast and can be worth nothing by the close. Cut after ${sd.maxHoldMin} minutes if it is not working.`] : []),
      up != null && down != null
        ? `Estimate: at the target ≈ ${money(up * 100 * pick.qty)} (${pct(up / pick.limit - 1)}); at the stop ≈ ${money(down * 100 * pick.qty)} (${pct(down / pick.limit - 1)}). Most you can lose: ${money(pick.cost)}.`
        : `Most you can lose: ${money(pick.cost)}.`,
    ];
    await notify(`${trading ? 'BUYING' : 'SIGNAL'} ${c.symbol} ${k.type.toUpperCase()} ${k.strike} ${sd.sameDay ? '0DTE' : k.expiry.slice(5)} @ ${pick.limit.toFixed(2)}`, plan.join('\n'));
    let qty = pick.qty, price = pick.limit, orderId = null;
    if (trading) {
      let f;
      try { f = await buy(k.symbol, pick.qty, pick.limit); } catch (e) { await notify(`Order failed: ${k.symbol}`, e.message); return false; }
      if (!f.qty) { await notify(`No fill: ${k.symbol}`, `The ${pick.limit.toFixed(2)} limit did not fill in 45 seconds and was cancelled.`); return false; }
      ({ qty, price } = f); orderId = f.id;
      await notify(`Filled ${qty} × ${k.symbol} @ ${price.toFixed(2)}`, `Cost ${money(price * 100 * qty)}.`);
    }
    ctx.st.trades++;
    ctx.st.open.push(openPos(c, c.price, m, { contract: k.symbol, qty, optEntry: price, optLast: price, score: c.score, t0: now(), shadow: !trading, orderId, ...sd }));
    saveState(ctx.st);
    return true;
  }

  async function manage(ctx, pos, price, m) {
    const q = await optQuote(pos.contract);
    if (q?.mid) pos.optLast = q.mid;
    if (q?.bid > 0) pos.bidLast = q.bid;
    const r = checkExit(pos, { price, optMid: q?.mid ?? null, m, closeMin: ctx.day.closeMin }, cfg.exits);
    if (r.moved) log(`${pos.symbol} is 1R ahead: stop moved to the entry price ${pos.entry.toFixed(2)}`);
    if (r.exit) await close(ctx, pos, r.exit, price, q);
  }

  async function close(ctx, pos, reason, price, q) {
    let exitPrice, qty = pos.qty;
    if (pos.shadow) exitPrice = q?.bid > 0 ? q.bid : pos.bidLast ?? pos.optLast ?? pos.optEntry; // alerts mode: assume selling at the bid
    else {
      const s = await sell(pos);
      if (!s.qty) { await notify(`Could not sell ${pos.contract}`, `Exit (${reason}) did not fill after 4 tries. Check the position in Alpaca.`); return; }
      exitPrice = s.avg; qty = s.qty;
      if (s.left) { pos.qty = s.left; await notify(`Partly sold ${pos.contract}`, `${s.left} contract(s) still open; will retry next minute.`); }
    }
    const pnl = Math.round((exitPrice - pos.optEntry) * 100 * qty * 100) / 100;
    if (qty >= pos.qty || pos.shadow) ctx.st.open = ctx.st.open.filter((p) => p !== pos);
    const trade = {
      date: ctx.date, mode, symbol: pos.symbol, setup: pos.setup, dir: pos.dir > 0 ? 'call' : 'put', contract: pos.contract, qty,
      optEntry: pos.optEntry, optExit: Math.round(exitPrice * 100) / 100, stockEntry: Math.round(pos.entry * 100) / 100, stockExit: Math.round(price * 100) / 100,
      pnl, reason, minutes: Math.round((now() - pos.t0) / 60000), score: pos.score,
    };
    recordClose(ctx.st, trade);
    journal(trade);
    saveState(ctx.st);
    await notify(`${trading ? 'SOLD' : 'EXIT'} ${pos.contract} @ ${exitPrice.toFixed(2)}: ${money(pnl)}`,
      `${reason}. ${pct(exitPrice / pos.optEntry - 1)} on the option; ${pos.symbol} ${pos.entry.toFixed(2)} → ${price.toFixed(2)}. Today: ${money(ctx.st.pnl)} over ${ctx.st.closed.length} trade(s).`);
  }

  async function tick(ctx) {
    const { day, st } = ctx, t = now(), m = Math.floor((t - day.openMs) / 60000) - 1; // last completed minute
    await refresh(ctx, t);
    if (st.open.length) {
      const prices = await stockPrices(st.open.map((p) => p.symbol), day, m);
      for (const pos of [...st.open]) await manage(ctx, pos, prices[pos.symbol], m);
    }
    if (screenDue(ctx, m)) {
      try { await screenStep(ctx, m); } catch (e) { screenFailed(ctx, m, e.message); }
    }
    const cands = day.evaluate(m, { news: ctx.news, now: t }).filter((c) => c.score >= cfg.strategy.minScore);
    if (cands.length) {
      const block = entryBlock(st, { cfg, m, closeMin: day.closeMin, account: trading ? await getAccount() : null });
      if (block) { cands.forEach((c) => day.mark(c)); log(`signal ${describe(cands[0])} not taken: ${block}`); }
      else for (const c of cands.slice(0, 3)) { day.mark(c); if (await enter(ctx, c, m)) break; }
    }
    if ((m + 1) % 15 === 0) heartbeat(ctx, m, t);
    saveState(st);
    return { m, cands };
  }

  function heartbeat(ctx, m, t) {
    const mk = ctx.day.market(m), top = ctx.day.evaluate(m, { news: ctx.news, now: t }).slice(0, 3).map((c) => `${c.symbol} ${c.setup} ${c.score}`).join(', ');
    const open = ctx.st.open.map((p) => `${p.contract}${p.optLast ? ' ' + pct(p.optLast / p.optEntry - 1) : ''}`).join(', ');
    log(`${clockText(m + 1)} · market ${mk > 0 ? 'up' : mk < 0 ? 'down' : 'mixed'} · open: ${open || 'none'} · today ${money(ctx.st.pnl)} · setups forming: ${top || 'none'}`);
  }

  // One trading session. With stopAt (a timestamp before the close) it stops there without the end-of-day
  // messages, leaving any position open and the state saved, so a later process can carry on.
  async function session(date, row, { once = false, stopAt = Infinity } = {}) {
    log(`Loading ${date}: price history, volume profiles, today's bars and news for ${syms.length} symbols…`);
    const ctx = await prepareDay(date, row, now());
    ctx.st = loadState(date);
    if (trading) { await getAccount(true); await reconcile(ctx); }
    if (once) return ctx;
    log(`Candidates: ${cfg.candidates.join(', ')} (${mode}).${cfg.screen.enabled ? ' The options screen picks which to track at 9:32 (after the first minute of trading).' : ''} Limits: ${money(cfg.budget.maxPremiumPerTrade)} a trade, ${cfg.budget.maxTradesPerDay} trades a day, done for the day at -${money(cfg.budget.dailyLossLimit)}.`);
    for (;;) {
      if (Math.floor((now() - ctx.day.openMs) / 60000) >= ctx.day.closeMin) break;
      if (now() >= stopAt) {
        saveState(ctx.st);
        log(`Stopping at ${stamp(now())} as asked; the next run carries on from the saved state.${ctx.st.open.length ? ` Open: ${ctx.st.open.map((p) => p.contract).join(', ')}.` : ''}`);
        return ctx;
      }
      try { await tick(ctx); } catch (e) { log(`check failed: ${e.message}`); }
      const step = Math.max(60, cfg.pollSeconds) * 1000;
      const next = ctx.day.openMs + (Math.floor((now() - ctx.day.openMs) / step) + 1) * step + 6000; // just after each minute bar closes
      await wait(Math.max(1000, Math.min(next, stopAt) - now()));
    }
    if (ctx.st.open.length) await notify('Still open at the close', ctx.st.open.map((p) => p.contract).join(', '));
    await notify(`Day done: ${money(ctx.st.pnl)}`, `${ctx.st.closed.length} trade(s)${ctx.st.closed.length ? ': ' + ctx.st.closed.map((x) => `${x.symbol} ${money(x.pnl)} (${x.reason})`).join('; ') : ''}.`);
    saveState(ctx.st);
    return ctx;
  }

  // ---------- one-off scans ----------
  function table(ctx, m, t) {
    const rows = ctx.day.status(m, ctx.news, t), f = (x, d = 2) => (x == null ? '—' : x.toFixed(d));
    print('Symbol    Price   Day%   ATR%  Volume  vs VWAP  News  Latest headline');
    for (const r of rows) {
      print(`${r.symbol.padEnd(6)} ${f(r.price).padStart(8)} ${(r.chg == null ? '—' : (r.chg * 100).toFixed(1)).padStart(6)} ${(r.atrPct == null ? '—' : (r.atrPct * 100).toFixed(1)).padStart(6)} ${(r.rvol == null ? '—' : r.rvol.toFixed(1) + '×').padStart(7)} ${(r.vsVwap == null ? '—' : (r.vsVwap * 100).toFixed(2) + '%').padStart(8)} ${f(r.news, 1).padStart(5)}  ${(r.headline || '').slice(0, 70)}`);
    }
  }

  async function scanNow(date, row) {
    const ctx = await session(date, row, { once: true }), t = now(), m = Math.floor((t - ctx.day.openMs) / 60000) - 1;
    if (cfg.screen.enabled) ctx.day.symbols = await previewScreen();
    const mk = ctx.day.market(m);
    print(`\n${date} ${clockText(m + 1)} ET · market ${mk > 0 ? 'up' : mk < 0 ? 'down' : 'mixed'}\n`);
    table(ctx, m, t);
    const cands = ctx.day.evaluate(m, { news: ctx.news, now: t });
    print(`\nSetups live right now (acting threshold ${cfg.strategy.minScore}):`);
    if (!cands.length) print('  none');
    for (const c of cands.slice(0, 5)) {
      print(`  ${describe(c)}: stop ${c.stop.toFixed(2)}, target ${c.target.toFixed(2)}. ${c.reasons.join('; ')}`);
      if (c.score >= cfg.strategy.minScore) {
        try {
          const p = await chooseContract(ctx, c);
          print(p.none ? `    no contract: ${p.none}` : `    ${p.qty} × ${p.contract.symbol} @ ${p.limit.toFixed(2)} (${money(p.cost)}), delta ${p.contract.absDelta.toFixed(2)}, spread ${(p.contract.spreadPct * 100).toFixed(0)}%`);
        } catch (e) { print(`    option chain failed: ${e.message}`); }
      }
    }
    return ctx;
  }

  // Market closed: show the last session, and every signal the strategy produced during it.
  async function scanLast() {
    const today = et(now()).date, cal = await api.calendar(addDays(today, -10), today);
    const row = cal.filter((r) => etTime(r.date, String(r.close).slice(0, 5)) <= now()).at(-1);
    if (!row) { print('No finished session found in the last 10 days.'); return null; }
    const date = row.date, close = etTime(date, String(row.close).slice(0, 5));
    log(`Market closed. Replaying the last session, ${date}…`);
    const ctx = await prepareDay(date, row, close), m = ctx.day.closeMin - 1;
    if (cfg.screen.enabled) ctx.day.symbols = await previewScreen();
    print(`\n${date} at the close${cfg.screen.enabled ? ', for the stocks the screen tracks' : ''}\n`);
    table(ctx, m, close);
    print(`\nSignals during ${date} at or above ${cfg.strategy.minScore} (before the one-position and daily limits):`);
    let n = 0;
    for (let i = 0; i < ctx.day.closeMin; i++) {
      for (const c of ctx.day.evaluate(i, { news: ctx.news, now: ctx.day.tOf(i + 1) })) {
        ctx.day.mark(c);
        if (c.score < cfg.strategy.minScore) continue;
        n++;
        print(`  ${clockText(i + 1)} ${describe(c)}: entry ${c.price.toFixed(2)}, stop ${c.stop.toFixed(2)}, target ${c.target.toFixed(2)}. ${c.reasons.join('; ')}`);
      }
    }
    if (!n) print('  none');
    return ctx;
  }

  // today: handle only today's session (wait for it if it hasn't started) and then return.
  // until: 'HH:MM' ET, stop today's session at that time (see session).
  async function run({ once = false, today = false, until = null } = {}) {
    const a = await getAccount(true);
    if (a) {
      const lvl = a.options_trading_level ?? a.options_approved_level;
      log(`Alpaca ${api.live ? 'LIVE' : 'paper'} account: equity ${money(+a.equity)}, options buying power ${money(num(a.options_buying_power) ?? num(a.buying_power) ?? 0)}, options level ${lvl ?? '?'}, day trades in the last 5 sessions ${a.daytrade_count ?? '?'}. Mode: ${mode}.`);
      if (trading && lvl != null && +lvl < 2) log('Warning: buying calls and puts needs options level 2 on this account. Orders will be rejected until it is approved.');
    }
    let lastDate = null;
    for (;;) {
      const clock = await api.clock(), t = Date.parse(clock.timestamp), d = et(t).date;
      const stopAt = until ? etTime(d, until) : Infinity;
      if (!once && today && t >= stopAt) { log(`It is past ${until} ET, the time this run was asked to stop. Nothing to do.`); return null; }
      if (clock.is_open) {
        const date = d, [row] = await api.calendar(date, date);
        if (once) return scanNow(date, row);
        if (date !== lastDate) { lastDate = date; const ctx = await session(date, row, { stopAt }); if (today) return ctx; continue; }
        await wait(60000);
        continue;
      }
      if (once) return scanLast();
      if (today && et(Date.parse(clock.next_open)).date !== d) { log(`No trading session left today. Next open ${stamp(Date.parse(clock.next_open))}.`); return null; }
      const ms = Date.parse(clock.next_open) - t;
      log(`Market closed. Next open ${stamp(Date.parse(clock.next_open))}.`);
      await wait(ms > 31 * 60000 ? 30 * 60000 : Math.max(ms + 2000, 2000));
    }
  }

  return { run, session, tick, prepareDay, enter, manage, scanNow, scanLast, previewScreen, loadState, saveState };
}
