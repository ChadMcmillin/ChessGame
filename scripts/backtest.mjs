// Backtest the Shine Score on weeks already played, using only what was known before each week:
// the player's earlier games, defence-vs-position from earlier games, and DraftKings' closing lines.
// Past injury reports aren't available, so the injury and teammates-out signals sit at zero here.
//
//   node scripts/backtest.mjs [fromWeek] [toWeek]     → writes data/backtest.json
//
// (Behind a proxy: NODE_USE_ENV_PROXY=1 node scripts/backtest.mjs)
import fs from 'node:fs';
import * as X from '../js/scout.js';
import { PROP_TYPES, seriesFor } from '../js/model.js';

const SITE = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl';
const WEB = 'https://site.web.api.espn.com/apis/common/v3/sports/football/nfl';
const CORE = 'https://sports.core.api.espn.com/v2/sports/football/leagues/nfl';
async function getJson(url, tries = 3) {
  for (let i = 0; ; i++) {
    try { const r = await fetch(url); if (!r.ok) throw new Error(`${r.status} ${url}`); return await r.json(); }
    catch (e) { if (i >= tries - 1) throw e; await new Promise((res) => setTimeout(res, 800 * (i + 1))); }
  }
}

const now = await getJson(`${SITE}/scoreboard`);
const season = now.season?.year, thisWeek = now.week?.number;
const from = Number(process.argv[2] || 4), to = Number(process.argv[3] || thisWeek - 1);
console.log(`Season ${season}: backtesting weeks ${from}–${to}`);
const players = X.compact(await getJson(`${WEB}/statistics/byathlete?region=us&lang=en&contentorigin=espn&isqualified=false&limit=1000&category=offense&sort=receiving.receivingYards:desc&season=${season}&seasontype=2`));
const byId = Object.fromEntries(players.map((p) => [p.id, p]));

// Every completed game in range with its closing lines and prop lines.
const games = [];
for (let w = from; w <= to; w++) {
  const sb = await getJson(`${SITE}/scoreboard?week=${w}&seasontype=2`);
  for (const e of sb.events || []) {
    const g = X.normGame(e);
    if (g.state !== 'post') continue;
    g.week = w;
    try {
      const odds = await getJson(`${CORE}/events/${g.id}/competitions/${g.id}/odds`);
      const dk = (odds.items || []).find((x) => x.provider?.id === '100') || (odds.items || [])[0];
      if (dk) g.lines = { total: dk.overUnder ?? null, spreadHome: dk.spread ?? null };
    } catch {}
    try { g.props = await X.loadProps(g.id); } catch { g.props = []; }
    games.push(g);
  }
  console.log(`week ${w}: ${games.filter((g) => g.week === w).length} games`);
}

// Game logs for everyone with a line, plus every involved skill player (for defence-vs-position).
const pids = new Set(games.flatMap((g) => g.props.map((p) => p.pid)).filter((id) => byId[id]));
players.filter((p) => X.involved(p)).forEach((p) => pids.add(p.id));
const logs = {};
await X.pool([...pids], 8, async (pid) => { logs[pid] = X.parseLog(await getJson(`${WEB}/athletes/${pid}/gamelog`)); });
console.log(`${Object.keys(logs).length} game logs`);
const entries = Object.entries(logs).map(([pid, log]) => ({ pos: byId[pid]?.pos, log })).filter((e) => e.pos);

const FAMILY = { passYds: 'passing yards', cmp: 'completions', att: 'pass attempts', passTd: 'passing TDs', rushYds: 'rushing yards', car: 'carries', rec: 'catches', 'rushYds|passYds': 'rushing + passing yards' };
const cases = [], dvpByWeek = {}, boCases = [];
for (const g of games) {
  const dvp = (dvpByWeek[g.week] ||= X.buildDvp(entries, g.week));
  for (const pr of g.props) {
    const pl = byId[pr.pid], log = logs[pr.pid];
    if (!pl || !log) continue;
    const played = log.find((r) => r.id === g.id);
    if (!played) continue; // did not play: the bet would have been void
    const before = log.filter((r) => (r.week ?? 0) < g.week);
    const opp = pl.team === g.home.id ? g.away : g.home;
    const m = dvp[opp.id]?.[pl.pos];
    const r = X.rateProp({ log: before, typeId: pr.t, line: pr.line, matchup: m && m.n >= 6 ? m : null });
    if (!r) continue;
    const sc = X.shineScore({ r, typeId: pr.t, log: before, pos: pl.pos, implied: X.impliedPoints(g, pl.team), oppAbbr: opp.abbr, family: FAMILY[X.PROP_STAT[pr.t][1]] });
    const actual = seriesFor([played.s], PROP_TYPES[pr.t].stats)[0];
    if (actual == null) continue;
    const [, use] = X.USAGE[pl.pos] || X.USAGE.WR, u = before.map((x) => use(x.s)), uA = u.reduce((x, y) => x + y, 0) / (u.length || 1), u3 = u.slice(0, 3).reduce((x, y) => x + y, 0) / Math.min(3, u.length || 1);
    const feat = { t: pr.t, open: pr.open, implied: X.impliedPoints(g, pl.team), formRatio: r.season ? r.recent / r.season : 1, useRatio: uA ? u3 / uA : 1, oppRaw: r.oppRaw, pModel: r.pModel, hitRate: r.hitRate, lineVsSeason: r.season ? pr.line / r.season : 1, lineVsForm: r.form ? pr.line / r.form : 1, suspect: r.suspect, fringe: r.fringe, n: r.n, home: pl.team === g.home.id, spreadFor: g.lines?.spreadHome == null ? null : (pl.team === g.home.id ? g.lines.spreadHome : -g.lines.spreadHome) };
    const bo = X.breakout({ log: before, typeId: pr.t, line: pr.line });
    if (bo) boCases.push({ pid: pl.id, b: bo, week: g.week, game: `${g.away.abbr} @ ${g.home.abbr}`, name: pl.name, pos: pl.pos, stat: bo.stat, line: pr.line, recent: bo.recent, actual, big: actual >= X.BIG * bo.recent, overLine: actual > pr.line });
    cases.push({ feat, week: g.week, gid: g.id, game: `${g.away.abbr} @ ${g.home.abbr}`, pid: pl.id, name: pl.name, pos: pl.pos, team: pl.team, stat: r.stat, line: pr.line, actual, hit: actual > pr.line, score: sc.score, tier: sc.tier, eligible: sc.eligible, pOver: r.pOver });
  }
}

const rate = (list) => ({ n: list.length, hits: list.filter((c) => c.hit).length });
const elig = cases.filter((c) => c.eligible);
const duos = [], gameTops = [];
for (let w = from; w <= to; w++) {
  const wk = cases.filter((c) => c.week === w);
  const { duo, stack } = X.pickDuo(wk);
  duos.push(...duo.map((c) => ({ ...c, stack })));
  for (const gid of new Set(wk.map((c) => c.gid))) { const top = X.pickDuo(wk.filter((c) => c.gid === gid)).duo[0]; if (top) gameTops.push(top); }
}
const bands = [[0, 50], [50, 60], [60, 70], [70, 101]].map(([lo, hi]) => ({ lo, hi, ...rate(elig.filter((c) => c.score >= lo && c.score < hi)) }));
const out = {
  generated: new Date().toISOString(), season, weeks: [from, to],
  note: 'Closing DraftKings lines; only information from before each week. Injury and teammates-out signals are not available for past weeks.',
  baseline: rate(elig), duo: { ...rate(duos), picks: duos.map(({ week, game, name, pos, stat, line, actual, hit, score, tier, stack }) => ({ week, game, name, pos, stat, line, actual, hit, score, tier, stack })) },
  gameTop: rate(gameTops), bands,
  weeksBothHit: (() => { let n = 0; for (let w = from; w <= to; w++) { const d = duos.filter((c) => c.week === w); if (d.length === 2 && d.every((c) => c.hit)) n++; } return n; })(),
};
if (process.env.DUMP) fs.writeFileSync(process.env.DUMP, JSON.stringify(cases));
// Breakout: each week's top two by big-game chance, and how every meaningful line fared by ratio.
const boPicks = [];
for (let w = from; w <= to; w++) boPicks.push(...X.pickBreakouts(boCases.filter((c) => c.week === w)));
const boAll = boCases.filter((c) => c.b.meaningful);
const cnt = (l, k) => ({ n: l.length, hits: l.filter((c) => c[k]).length });
out.breakout = {
  big: X.BIG, base: cnt(boAll, 'big'), picks: cnt(boPicks, 'big'), picksOverLine: cnt(boPicks, 'overLine'),
  bands: [[0, 1], [1, 1.15], [1.15, 1.3], [1.3, 1.5], [1.5, 99]].map(([lo, hi]) => ({ lo, hi, ...cnt(boAll.filter((c) => c.b.ratio >= lo && c.b.ratio < hi), 'big') })),
  list: boPicks.map(({ week, game, name, pos, stat, line, recent, actual, big, overLine, b }) => ({ week, game, name, pos, stat, line, recent: Math.round(recent * 10) / 10, actual, big, overLine, p: Math.round(b.p * 100) })),
};
console.log(`breakout picks: big game ${out.breakout.picks.hits}/${out.breakout.picks.n}, over the line ${out.breakout.picksOverLine.hits}/${out.breakout.picksOverLine.n}; all meaningful lines big ${out.breakout.base.hits}/${out.breakout.base.n}`);
fs.mkdirSync(new URL('../data/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL('../data/backtest.json', import.meta.url), JSON.stringify(out, null, 1));
const pct = (x) => (x.n ? `${x.hits}/${x.n} = ${Math.round((x.hits / x.n) * 100)}%` : '–');
console.log(`all eligible overs: ${pct(out.baseline)}\nduo picks: ${pct(out.duo)} (both hit in ${out.weeksBothHit} of ${to - from + 1} weeks)\nper-game top pick: ${pct(out.gameTop)}`);
for (const b of bands) console.log(`score ${b.lo}–${b.hi - 1}: ${pct(b)}`);
