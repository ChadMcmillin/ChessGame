// Gridiron Scout data layer. Everything comes from ESPN's public NFL feed, called from the browser.
// When the feed can't be reached (or the page runs somewhere that blocks it), a saved snapshot file
// `snap.json` beside the page is used instead, if one is present.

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
  return {
    id: e.id, date: e.date, state: st.state, detail: st.shortDetail || '',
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
