// Gridiron Scout, NBA side. Everything comes from ESPN's public NBA feed, called from the browser.
// When the feed can't be reached, a saved snapshot `nba-snap.json` beside the page is used, if present.

const SITE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const WEB = 'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba';
const CORE = 'https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba';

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
  snapP ||= fetch('nba-snap.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  return snapP;
}

function normTeam(q) {
  const t = q.team;
  return {
    id: t.id, abbr: t.abbreviation, name: t.shortDisplayName || t.name, full: t.displayName,
    color: '#' + (t.color || '555555'), record: q.records?.find((r) => r.type === 'total')?.summary || q.records?.[0]?.summary || '', score: q.score ?? null,
  };
}
export function normGame(e) {
  const c = e.competitions[0], st = c.status?.type || {}, o = (c.odds || [])[0];
  const num = (x) => (typeof x === 'number' && isFinite(x) ? x : null);
  return {
    id: e.id, date: e.date, state: st.state, detail: st.shortDetail || '',
    home: normTeam(c.competitors.find((x) => x.homeAway === 'home')),
    away: normTeam(c.competitors.find((x) => x.homeAway === 'away')),
    lines: { total: num(o?.overUnder), spreadHome: num(o?.spread) },
  };
}
const ymd = (d) => d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).replace(/-/g, '');

// Today's games and the next two days', by US Eastern date.
export async function loadGames() {
  const first = await getJson(`${SITE}/scoreboard`);
  let events = first.events || [];
  for (let i = 1; i <= 2; i++) {
    try { events = events.concat((await getJson(`${SITE}/scoreboard?dates=${ymd(new Date(Date.now() + i * 864e5))}`)).events || []); } catch {}
  }
  const seen = new Set(), games = [];
  for (const e of events) { if (seen.has(e.id)) continue; seen.add(e.id); try { games.push(normGame(e)); } catch {} }
  games.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  return { games, season: first.season?.year, type: first.season?.type };
}

// ESPN's league-wide table -> one record of per-game averages per player.
export function compact(raw) {
  const idx = {};
  (raw.categories || []).forEach((c) => { idx[c.name] = Object.fromEntries((c.names || []).map((n, i) => [n, i])); });
  return (raw.athletes || []).map((a) => {
    const ath = a.athlete || {}, cats = Object.fromEntries((a.categories || []).map((c) => [c.name, c.values || []]));
    const v = (cat, name) => { const x = cats[cat]?.[idx[cat]?.[name]]; return typeof x === 'number' && isFinite(x) ? x : 0; };
    return {
      id: ath.id, name: ath.displayName, short: ath.shortName || ath.displayName, pos: ath.position?.abbreviation || '', team: ath.teamId,
      gp: v('general', 'gamesPlayed'), min: v('general', 'avgMinutes'), pts: v('offensive', 'avgPoints'), reb: v('general', 'avgRebounds'),
      ast: v('offensive', 'avgAssists'), tpm: v('offensive', 'avgThreePointFieldGoalsMade'), tpa: v('offensive', 'avgThreePointFieldGoalsAttempted'),
      fgm: v('offensive', 'avgFieldGoalsMade'), fga: v('offensive', 'avgFieldGoalsAttempted'), ftm: v('offensive', 'avgFreeThrowsMade'), fta: v('offensive', 'avgFreeThrowsAttempted'),
      stl: v('defensive', 'avgSteals'), blk: v('defensive', 'avgBlocks'), tov: v('offensive', 'avgTurnovers'),
      dd: v('general', 'doubleDouble'),
    };
  }).filter((p) => p.id && p.team);
}
export async function loadPlayers(season, type = 2) {
  const key = `nba:players:${season}:${type}`, hit = store.get(key, 3 * 36e5);
  if (hit) return hit;
  const list = compact(await getJson(`${WEB}/statistics/byathlete?region=us&lang=en&contentorigin=espn&isqualified=false&limit=1000&season=${season}&seasontype=${type}`));
  store.set(key, list);
  return list;
}

// Injury report for one game: athleteId -> {status, what}.
export async function loadInjuries(gameId) {
  const d = await getJson(`${SITE}/summary?event=${gameId}`);
  const out = {};
  for (const t of d.injuries || []) for (const i of t.injuries || []) {
    const id = i.athlete?.id;
    if (id) out[id] = { status: i.status || '', what: i.details?.type || '', team: t.team?.id || null, name: i.athlete?.displayName || '' };
  }
  return out;
}

// A player's regular-season games, newest first. "9-26" style cells are split into made/attempted.
export function parseLog(d) {
  const names = d.names || [];
  const reg = (d.seasonTypes || []).filter((s) => /regular/i.test(s.displayName));
  const rows = [];
  for (const cat of reg.flatMap((s) => s.categories || [])) for (const ev of cat.events || []) {
    const meta = d.events?.[ev.eventId] || {}, s = {};
    names.forEach((n, i) => {
      const raw = String(ev.stats?.[i] ?? '');
      if (n.includes('-')) { const [a, b] = n.split('-'), [x, y] = raw.split('-').map(Number); s[a] = x || 0; s[b] = y || 0; }
      else { const x = parseFloat(raw); s[n] = isNaN(x) ? 0 : x; }
    });
    rows.push({ id: ev.eventId, date: meta.gameDate || '', opp: `${meta.atVs || ''} ${meta.opponent?.abbreviation || ''}`.trim(), result: meta.gameResult ? `${meta.gameResult} ${meta.score || ''}`.trim() : '', s });
  }
  return rows.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
}
export async function loadLog(athleteId) {
  const key = `nba:log:${athleteId}`, hit = store.get(key, 3 * 36e5);
  if (hit) return hit;
  const rows = parseLog(await getJson(`${WEB}/athletes/${athleteId}/gamelog`));
  store.set(key, rows);
  return rows;
}

// DraftKings player prop types (free lines via ESPN) and the box-score stats each one adds up.
export const PROPS = {
  1: ['Points', ['points']], 3: ['Rebounds', ['totalRebounds']], 2: ['Assists', ['assists']], 4: ['3-Pointers', ['threePointFieldGoalsMade']],
  90: ['Pts+Reb+Ast', ['points', 'totalRebounds', 'assists']], 88: ['Pts+Reb', ['points', 'totalRebounds']], 87: ['Pts+Ast', ['points', 'assists']], 89: ['Reb+Ast', ['totalRebounds', 'assists']],
};
export const PROP_ORDER = [1, 3, 2, 4, 90, 88, 87, 89];
export async function loadProps(gameId) {
  const base = `${CORE}/events/${gameId}/competitions/${gameId}/odds/100/propBets?limit=1000`;
  const first = await getJson(base), pages = [first];
  for (let p = 2; p <= Math.min(first.pageCount || 1, 3); p++) pages.push(await getJson(`${base}&page=${p}`));
  const seen = new Set(), out = [];
  for (const it of pages.flatMap((x) => x.items || [])) {
    const t = Number(it.type?.id), pid = it.athlete?.$ref?.match(/athletes\/(\d+)/)?.[1], line = it.current?.target?.value;
    if (!PROPS[t] || !pid || line == null || seen.has(`${pid}|${t}`)) continue;
    seen.add(`${pid}|${t}`);
    out.push({ pid, t, line, open: it.open?.target?.value ?? null });
  }
  return out;
}

// ---------- derived numbers ----------
export const statOf = (s, t) => PROPS[t][1].reduce((a, k) => a + (s[k] || 0), 0);
// A prop line against the player's real games: plain counts, no prediction.
export function lineVsGames(log, t, line) {
  const vals = (log || []).filter((r) => (r.s.minutes || 0) > 0).map((r) => statOf(r.s, t));
  const last10 = vals.slice(0, 10), last5 = vals.slice(0, 5);
  const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  return { vals: last10, season: avg(vals), avg5: avg(last5), avg10: avg(last10), over10: last10.filter((v) => v > line).length, n10: last10.length, over: vals.filter((v) => v > line).length, n: vals.length };
}
// Rotation players: real minutes, sorted by minutes.
export const rotation = (players, teamId) => players.filter((p) => p.team === teamId && p.gp > 0 && p.min >= 8).sort((a, b) => b.min - a.min);
// Points a team is expected to score, from the game total and spread.
export function impliedPoints(g, teamId) {
  const { total, spreadHome } = g?.lines || {};
  if (total == null || spreadHome == null) return null;
  return teamId === g.home.id ? (total - spreadHome) / 2 : (total + spreadHome) / 2;
}
// Share of the team's points and shots a player accounts for in the games they play.
// Compares the player's per-game numbers with the team's per-game totals, so missed games don't shrink it.
export function shares(players, p) {
  const team = players.filter((x) => x.team === p.team), games = Math.max(1, ...team.map((x) => x.gp));
  const perGame = (k) => team.reduce((a, x) => a + x[k] * x.gp, 0) / games;
  return { pts: perGame('pts') ? p.pts / perGame('pts') : 0, fga: perGame('fga') ? p.fga / perGame('fga') : 0 };
}
export const pct = (m, a) => (a > 0 ? (m / a) * 100 : null);
export async function pool(items, limit, fn) {
  let i = 0;
  const worker = async () => { while (i < items.length) { const it = items[i++]; try { await fn(it); } catch {} } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
