// Gridiron Scout data layer. Everything comes from ESPN's public NFL feed, called from the browser.
// When the feed can't be reached (or the page runs somewhere that blocks it), a saved snapshot file
// `snap.json` beside the page is used instead, if one is present.

import { projectStat, seriesFor, normCdf, poissonCdf, PROP_TYPES } from './model.js';

const SITE = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl';
const WEB = 'https://site.web.api.espn.com/apis/common/v3/sports/football/nfl';
export const POSITIONS = ['QB', 'RB', 'WR', 'TE'];

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}
const store = {
  get(k, maxAge) { try { const v = JSON.parse(localStorage.getItem(k)); return v && Date.now() - v.at < maxAge ? v.data : null; } catch { return null; } },
  set(k, data) { try { localStorage.setItem(k, JSON.stringify({ at: Date.now(), data })); } catch {} },
};

let snapP = null;
export function snapshot() {
  snapP ||= fetch('snap.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  return snapP;
}

function normTeam(q) {
  const t = q.team;
  return {
    id: t.id, abbr: t.abbreviation, name: t.shortDisplayName || t.name, full: t.displayName,
    color: '#' + (t.color || '555555'), alt: '#' + (t.alternateColor || 'cccccc'),
    record: q.records?.find((r) => r.type === 'total')?.summary || '', score: q.score ?? null,
  };
}
export function normGame(e) {
  const c = e.competitions[0], st = c.status?.type || {};
  const o = (c.odds || [])[0], num = (x) => (typeof x === 'number' && isFinite(x) ? x : null);
  return {
    id: e.id, date: e.date, state: st.state, detail: st.shortDetail || '',
    // DraftKings' game total and the home team's spread, for each side's expected points.
    lines: { total: num(o?.overUnder), spreadHome: num(o?.spread) },
    home: normTeam(c.competitors.find((x) => x.homeAway === 'home')),
    away: normTeam(c.competitors.find((x) => x.homeAway === 'away')),
  };
}

// This week's games plus next week's, so Thursday through Monday is always covered.
export async function loadGames() {
  const d = await getJson(`${SITE}/scoreboard`);
  let events = d.events || [];
  const wk = d.week?.number, type = d.season?.type;
  if (wk && type) { try { events = events.concat((await getJson(`${SITE}/scoreboard?week=${wk + 1}&seasontype=${type}`)).events || []); } catch {} }
  const seen = new Set(), games = [];
  for (const e of events) { if (seen.has(e.id)) continue; seen.add(e.id); try { games.push(normGame(e)); } catch {} }
  games.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  return { games, season: d.season?.year };
}

// Turn ESPN's league-wide "byathlete" table into a small record per offensive player.
// pa: [cmp, att, yds, td, int]  ru: [car, yds, td, long]  re: [rec, tgt, yds, td, long, yac]
export function compact(raw) {
  const idx = {};
  (raw.categories || []).forEach((c) => { idx[c.name] = Object.fromEntries((c.names || []).map((n, i) => [n, i])); });
  const out = [];
  for (const a of raw.athletes || []) {
    const ath = a.athlete || {}, pos0 = ath.position?.abbreviation, pos = pos0 === 'FB' ? 'RB' : pos0;
    if (!POSITIONS.includes(pos)) continue;
    const cats = Object.fromEntries((a.categories || []).map((c) => [c.name, c.values || []]));
    const v = (cat, name) => { const x = cats[cat]?.[idx[cat]?.[name]]; return typeof x === 'number' && isFinite(x) ? x : 0; };
    out.push({
      id: ath.id, name: ath.displayName, short: ath.shortName || ath.displayName, pos, team: ath.teamId,
      gp: v('general', 'gamesPlayed'),
      pa: [v('passing', 'completions'), v('passing', 'passingAttempts'), v('passing', 'passingYards'), v('passing', 'passingTouchdowns'), v('passing', 'interceptions')],
      ru: [v('rushing', 'rushingAttempts'), v('rushing', 'rushingYards'), v('rushing', 'rushingTouchdowns'), v('rushing', 'longRushing')],
      re: [v('receiving', 'receptions'), v('receiving', 'receivingTargets'), v('receiving', 'receivingYards'), v('receiving', 'receivingTouchdowns'), v('receiving', 'longReception'), v('receiving', 'receivingYardsAfterCatch')],
    });
  }
  return out;
}

// Season stats for every offensive player in one request (about 600 players), kept for 3 hours.
export async function loadPlayers(season) {
  const key = `gs:players:${season}`, hit = store.get(key, 3 * 36e5);
  if (hit) return hit;
  const raw = await getJson(`${WEB}/statistics/byathlete?region=us&lang=en&contentorigin=espn&isqualified=false&limit=1000&category=offense&sort=receiving.receivingYards:desc&season=${season}&seasontype=2`);
  const list = compact(raw);
  store.set(key, list);
  return list;
}

// Injury report for one game: athleteId -> {status, what}.
export async function loadInjuries(gameId) {
  const d = await getJson(`${SITE}/summary?event=${gameId}`);
  const out = {};
  for (const t of d.injuries || []) for (const i of t.injuries || []) {
    const id = i.athlete?.id;
    if (id) out[id] = { status: i.status || i.type?.description || '', what: i.details?.type || '' };
  }
  return out;
}

// One player's regular-season games, most recent first.
export async function loadLog(athleteId) {
  const key = `gs:log:${athleteId}`, hit = store.get(key, 6 * 36e5);
  if (hit) return hit;
  const d = await getJson(`${WEB}/athletes/${athleteId}/gamelog`);
  const games = parseLog(d);
  store.set(key, games);
  return games;
}
export function parseLog(d) {
  const names = d.names || [], reg = (d.seasonTypes || []).find((s) => /regular/i.test(s.displayName)) || d.seasonTypes?.[0];
  const num = (x) => { const n = parseFloat(String(x ?? '').replace(/,/g, '')); return isNaN(n) ? 0 : n; };
  const rows = [];
  for (const cat of reg?.categories || []) for (const ev of cat.events || []) {
    const meta = d.events?.[ev.eventId] || {}, s = {};
    names.forEach((n, i) => { s[n] = num(ev.stats?.[i]); });
    rows.push({ id: ev.eventId, week: meta.week, opp: `${meta.atVs || ''} ${meta.opponent?.abbreviation || meta.opponent || ''}`.trim(), result: meta.gameResult ? `${meta.gameResult} ${meta.score || ''}`.trim() : '', s });
  }
  return rows.sort((a, b) => (b.week || 0) - (a.week || 0));
}

// ---------- derived numbers ----------
export const perGame = (total, p) => (p.gp > 0 ? total / p.gp : 0);
export const teamTargets = (players, teamId) => players.filter((p) => p.team === teamId).reduce((a, p) => a + p.re[1], 0);

// The headline number each position is ranked and drawn by.
export function primary(p) {
  if (p.pos === 'QB') return perGame(p.pa[2], p);
  if (p.pos === 'RB') return perGame(p.ru[1] + p.re[2], p);
  return perGame(p.re[2], p);
}
// Whether a player has a real role, so backups with one snap don't crowd the board.
export function involved(p) {
  if (!p.gp) return false;
  if (p.pos === 'QB') return p.pa[1] / p.gp >= 4;
  if (p.pos === 'RB') return (p.ru[0] + p.re[1]) / p.gp >= 2;
  return p.re[1] / p.gp >= 1;
}

// Columns per position: [label, title, value(p, ctx), digits].
export const COLS = {
  QB: [
    ['YDS/G', 'Passing yards per game', (p) => perGame(p.pa[2], p), 1],
    ['TD', 'Passing touchdowns', (p) => p.pa[3], 0],
    ['INT', 'Interceptions', (p) => p.pa[4], 0],
    ['CMP%', 'Completion percentage', (p) => (p.pa[1] ? (p.pa[0] / p.pa[1]) * 100 : 0), 1],
    ['RUSH/G', 'Rushing yards per game', (p) => perGame(p.ru[1], p), 1],
  ],
  RB: [
    ['CAR/G', 'Carries per game', (p) => perGame(p.ru[0], p), 1],
    ['RUSH/G', 'Rushing yards per game', (p) => perGame(p.ru[1], p), 1],
    ['YPC', 'Yards per carry', (p) => (p.ru[0] ? p.ru[1] / p.ru[0] : 0), 1],
    ['TGT/G', 'Targets per game', (p) => perGame(p.re[1], p), 1],
    ['TD', 'Rushing + receiving touchdowns', (p) => p.ru[2] + p.re[3], 0],
  ],
  WR: [
    ['TGT/G', 'Targets per game', (p) => perGame(p.re[1], p), 1],
    ['TGT%', "Share of the team's targets", (p, c) => (c.targets ? (p.re[1] / c.targets) * 100 : 0), 0],
    ['REC/G', 'Receptions per game', (p) => perGame(p.re[0], p), 1],
    ['YDS/G', 'Receiving yards per game', (p) => perGame(p.re[2], p), 1],
    ['TD', 'Receiving touchdowns', (p) => p.re[3], 0],
  ],
};
COLS.TE = COLS.WR;

// Where a team's targets go, by position (shares of 1).
export function targetSplit(players, teamId) {
  const total = teamTargets(players, teamId) || 1, out = { WR: 0, TE: 0, RB: 0 };
  for (const p of players) if (p.team === teamId && out[p.pos] != null) out[p.pos] += p.re[1] / total;
  return out;
}

// One line describing a player's season, used in the expanded view.
export function seasonLine(p) {
  const g = `${p.gp} game${p.gp === 1 ? '' : 's'}`;
  const f = (n) => Math.round(n).toLocaleString('en-US');
  const parts = [g];
  if (p.pos === 'QB') parts.push(`${f(p.pa[0])}/${f(p.pa[1])} passing, ${f(p.pa[2])} yds, ${p.pa[3]} TD, ${p.pa[4]} INT`);
  if (p.ru[0] && (p.pos !== 'WR' && p.pos !== 'TE' || p.ru[0] >= 3)) parts.push(`${f(p.ru[0])} carries, ${f(p.ru[1])} yds, ${p.ru[2]} TD, long ${p.ru[3]}`);
  if (p.re[1]) parts.push(`${f(p.re[0])} catches on ${f(p.re[1])} targets (${Math.round((p.re[0] / p.re[1]) * 100)}%), ${f(p.re[2])} yds, ${p.re[3]} TD, long ${p.re[4]}${p.re[5] ? `, ${f(p.re[5])} after the catch` : ''}`);
  return parts.join(' · ');
}

// Game-log columns per position: [label, statName or fn].
export const LOG_COLS = {
  QB: [['C/A', (s) => `${s.completions ?? 0}/${s.passingAttempts ?? 0}`], ['YDS', 'passingYards'], ['TD', 'passingTouchdowns'], ['INT', 'interceptions'], ['RUSH', 'rushingYards']],
  RB: [['CAR', 'rushingAttempts'], ['RUSH', 'rushingYards'], ['TGT', 'receivingTargets'], ['REC', 'receptions'], ['REC YDS', 'receivingYards'], ['TD', (s) => (s.rushingTouchdowns || 0) + (s.receivingTouchdowns || 0)]],
  WR: [['TGT', 'receivingTargets'], ['REC', 'receptions'], ['YDS', 'receivingYards'], ['TD', 'receivingTouchdowns'], ['LNG', 'longReception']],
};
LOG_COLS.TE = LOG_COLS.WR;
// The yards number a game log is charted by.
export const logYards = (pos, s) => (pos === 'QB' ? s.passingYards || 0 : pos === 'RB' ? (s.rushingYards || 0) + (s.receivingYards || 0) : s.receivingYards || 0);

// ---------- prop lines vs form ----------
const CORE = 'https://sports.core.api.espn.com/v2/sports/football/leagues/nfl';

const YARDS = new Set([8, 12, 13, 18, 20]);
// DraftKings prop types we can project from a game log, and which defensive number adjusts each.
export const PROP_STAT = {
  8: ['Pass Yds', 'passYds'], 9: ['Completions', 'cmp'], 10: ['Pass TDs', 'passTd'], 16: ['Pass Att', 'att'],
  18: ['Pass+Rush Yds', 'passYds'], 11: ['Carries', 'car'], 12: ['Rush Yds', 'rushYds'], 13: ['Rec Yds', 'passYds'],
  14: ['Receptions', 'rec'], 20: ['Rush+Rec Yds', 'rushYds|passYds'],
};

// DraftKings' current pregame prop lines for one game (free via ESPN), one row per player and type.
export async function loadProps(gameId) {
  const base = `${CORE}/events/${gameId}/competitions/${gameId}/odds/100/propBets?limit=1000`;
  const first = await getJson(base), pages = [first];
  for (let p = 2; p <= Math.min(first.pageCount || 1, 3); p++) pages.push(await getJson(`${base}&page=${p}`));
  const seen = new Set(), out = [];
  for (const it of pages.flatMap((x) => x.items || [])) {
    const t = Number(it.type?.id), pid = it.athlete?.$ref?.match(/athletes\/(\d+)/)?.[1], line = it.current?.target?.value;
    if (!PROP_STAT[t] || !pid || line == null || seen.has(`${pid}|${t}`)) continue;
    seen.add(`${pid}|${t}`);
    out.push({ pid, t, line, open: it.open?.target?.value ?? null });
  }
  return out;
}

// What a defence has allowed per game this season.
export async function loadOpp(teamId) {
  const key = `gs:opp:${teamId}`, hit = store.get(key, 6 * 36e5);
  if (hit) return hit;
  const d = await getJson(`${SITE}/teams/${teamId}/statistics`);
  const cats = Object.fromEntries((d.results?.opponent || []).map((c) => [c.name, Object.fromEntries((c.stats || []).map((s) => [s.name, s.value]))]));
  const gp = cats.passing?.teamGamesPlayed || cats.rushing?.teamGamesPlayed || 0;
  if (!gp) return null;
  const pg = (c, n) => (cats[c]?.[n] ?? 0) / gp;
  const out = { gp, passYds: pg('passing', 'passingYards'), cmp: pg('passing', 'completions'), att: pg('passing', 'passingAttempts'), passTd: pg('passing', 'passingTouchdowns'),
    rushYds: pg('rushing', 'rushingYards'), car: pg('rushing', 'rushingAttempts'), rec: pg('receiving', 'receptions') };
  store.set(key, out);
  return out;
}

// League per-team-game averages, from the season stats already loaded.
export function leagueAverages(players) {
  const teams = {}, t = { passYds: 0, cmp: 0, att: 0, passTd: 0, rushYds: 0, car: 0, rec: 0 };
  for (const p of players) {
    teams[p.team] = Math.max(teams[p.team] || 0, p.gp);
    t.passYds += p.pa[2]; t.cmp += p.pa[0]; t.att += p.pa[1]; t.passTd += p.pa[3]; t.rushYds += p.ru[1]; t.car += p.ru[0]; t.rec += p.re[0];
  }
  const games = Object.values(teams).reduce((a, b) => a + b, 0) || 1;
  return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v / games]));
}

// How much more (or less) of this stat the opponent gives up than an average defence.
// Only half of the difference is applied, and never more than ±15%: a season of defence is a noisy sample.
export function oppFactor(opp, lg, typeId) {
  if (!opp || !lg || !PROP_STAT[typeId]) return { f: 1, raw: 1 };
  const keys = PROP_STAT[typeId][1].split('|');
  const raw = keys.reduce((a, k) => a + (lg[k] ? opp[k] / lg[k] : 1), 0) / keys.length;
  return { f: Math.min(1.15, Math.max(0.85, 1 + 0.5 * (raw - 1))), raw };
}

/**
 * Rate one prop line against a player's form.
 * log: parseLog() rows, newest first. Returns null when there are fewer than 3 games to go on.
 */
export function rateProp({ log, typeId, line, opp, lg }) {
  const def = PROP_TYPES[typeId];
  if (!def || line == null) return null;
  const vals = seriesFor((log || []).map((r) => r.s), def.stats);
  const form = projectStat(vals, def.cv);
  if (!form) return null;
  const m = oppFactor(opp, lg, typeId), proj = form.mean * m.f;
  // Small whole-number markets (1.5 TDs, 3.5 catches) are lumpy, so count them out exactly.
  const discrete = def.dist === 'p' || (def.count && line < 7);
  const pModel = discrete ? 1 - poissonCdf(Math.floor(line), Math.max(proj, 0.01)) : 1 - normCdf((line - proj) / form.sd);
  // How often they've actually cleared this exact line, recent games counting more (and pulled toward
  // 50% for short histories). Blending it in keeps one or two huge games from carrying the projection.
  let sw = 0, sh = 0;
  vals.forEach((v, i) => { const w = 0.88 ** i; sw += w; sh += w * (v > line ? 1 : 0); });
  const hitRate = (sh + 0.5) / (sw + 1);
  const p = Math.min(0.97, Math.max(0.03, 0.6 * pModel + 0.4 * hitRate));
  const last5 = vals.slice(0, 5);
  return {
    stat: PROP_STAT[typeId][0], line, proj, form: form.mean, season: form.season, recent: form.recent, sd: form.sd,
    factor: m.f, oppRaw: m.raw, pOver: p, pModel, hitRate, values: vals,
    // Tiny yardage lines belong to fringe roles, where almost any catch clears them; not worth ranking.
    fringe: YARDS.has(Number(typeId)) && line < 15,
    hits: vals.filter((v) => v > line).length, n: vals.length,
    hits5: last5.filter((v) => v > line).length, n5: last5.length,
    // Far from the line before kickoff usually means the role changed (injury, depth chart, trade).
    suspect: !discrete && line >= 15 && Math.abs(form.mean - line) > 0.25 * line,
  };
}

// Run async jobs a few at a time.
export async function pool(items, limit, fn) {
  let i = 0;
  const worker = async () => { while (i < items.length) { const it = items[i++]; try { await fn(it); } catch {} } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// ---------- spotlight: the one or two players whose night it is ----------
// Points a team is expected to score, from the game total and spread.
export function impliedPoints(g, teamId) {
  const { total, spreadHome } = g?.lines || {};
  if (total == null || spreadHome == null) return null;
  return teamId === g.home.id ? (total - spreadHome) / 2 : (total + spreadHome) / 2;
}
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const USAGE = {
  QB: ['Pass attempts', (s) => s.passingAttempts || 0],
  RB: ['Carries + targets', (s) => (s.rushingAttempts || 0) + (s.receivingTargets || 0)],
  WR: ['Targets', (s) => s.receivingTargets || 0],
};
USAGE.TE = USAGE.WR;

/**
 * Build the case that a player clears a line tonight. Every check is independent evidence:
 * the three gates (chance, track record, health) must all pass, and at least two of the four
 * supporting signals (trend, usage, matchup, game script) must agree before a player is spotlighted.
 * r: rateProp() result. log: parseLog() rows. injury: {status} or null. implied: team points or null.
 */
export function shineCase({ r, typeId, log, pos, injury, implied, oppAbbr = 'Opponent', family = 'this stat' }) {
  const [uLabel, use] = USAGE[pos] || USAGE.WR, u = (log || []).map((x) => use(x.s));
  const u3 = avg(u.slice(0, 3)), uAll = avg(u), f1 = (v) => (Math.round(v * 10) / 10).toString();
  const dv = r.oppRaw - 1;
  const gates = [
    { k: 'chance', ok: r.pOver >= 0.62, text: `${Math.round(r.pOver * 100)}% chance to clear ${r.line}, projecting ${f1(r.proj)}` },
    { k: 'history', ok: r.n >= 5 && r.hits / r.n >= 0.7 && r.hits5 >= 3, text: `Cleared ${r.line} in ${r.hits} of ${r.n} games, ${r.hits5} of the last ${r.n5}` },
    { k: 'health', ok: !injury, text: injury ? `On the injury report: ${injury.status}` : 'Not on the injury report' },
  ];
  const support = [
    { k: 'trend', ok: r.recent >= r.season, text: `Last 4 games average ${f1(r.recent)}, season ${f1(r.season)}` },
    { k: 'usage', ok: uAll > 0 && u3 >= uAll, text: `${uLabel}: ${f1(u3)} a game over the last 3, season ${f1(uAll)}` },
    { k: 'matchup', ok: dv >= 0.03, text: Math.abs(dv) < 0.03 ? `${oppAbbr} is about average against ${family}` : `${oppAbbr} allows ${Math.round(Math.abs(dv) * 100)}% ${dv > 0 ? 'more' : 'fewer'} ${family} than average` },
  ];
  if (implied != null) support.push({ k: 'script', ok: implied >= 23, text: `Team expected to score ${f1(implied)} points` });
  const backed = support.filter((c) => c.ok).length;
  // A big night means yards, or a real target load: not clearing 2.5 catches.
  const headline = YARDS.has(Number(typeId)) || (Number(typeId) === 14 && r.line >= 4.5);
  const clean = !r.suspect && !r.fringe && headline;
  // Momentum: their form or their usage has to be rising into this game.
  const momentum = support[0].ok || support[1].ok;
  const qualifies = clean && gates.every((c) => c.ok) && backed >= 2 && momentum;
  // Ranked by the chance itself, plus a little for each extra signal that agrees.
  const score = r.pOver + 0.03 * backed + (clean ? 0 : -1) + gates.filter((c) => c.ok).length * 0.02;
  return { qualifies, clean, score, checks: [...gates, ...support], backed, of: support.length };
}

// From every rated line, pick at most `max` different players: their single strongest line each.
export function pickSpotlight(cases, max = 2) {
  const best = new Map();
  for (const c of cases) if (!best.has(c.pid) || best.get(c.pid).score < c.score) best.set(c.pid, c);
  const all = [...best.values()].sort((a, b) => b.score - a.score);
  const picks = all.filter((c) => c.qualifies).slice(0, max);
  return { picks, closest: picks.length ? [] : all.filter((c) => c.clean).slice(0, max) };
}
