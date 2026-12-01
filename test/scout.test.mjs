import test from 'node:test';
import assert from 'node:assert/strict';
import * as X from '../js/scout.js';

// A trimmed copy of ESPN's league-wide "byathlete" table: same layout, two teams, five players.
const cats = [
  { name: 'general', names: ['gamesPlayed'] },
  { name: 'passing', names: ['completions', 'passingAttempts', 'passingYards', 'passingTouchdowns', 'interceptions'] },
  { name: 'rushing', names: ['rushingAttempts', 'rushingYards', 'rushingTouchdowns', 'longRushing'] },
  { name: 'receiving', names: ['receptions', 'receivingTargets', 'receivingYards', 'receivingTouchdowns', 'longReception', 'receivingYardsAfterCatch'] },
];
const ath = (id, pos, team, gp, pa, ru, re) => ({
  athlete: { id, displayName: 'P' + id, shortName: 'P. ' + id, position: { abbreviation: pos }, teamId: team },
  categories: [{ name: 'general', values: [gp] }, { name: 'passing', values: pa }, { name: 'rushing', values: ru }, { name: 'receiving', values: re }],
});
const raw = {
  categories: cats,
  athletes: [
    ath('1', 'QB', 'A', 10, [220, 330, 2500, 20, 5], [30, 150, 1, 20], [0, 0, 0, 0, 0, 0]),
    ath('2', 'WR', 'A', 10, [0, 0, 0, 0, 0], [0, 0, 0, 0], [60, 90, 900, 6, 50, 300]),
    ath('3', 'TE', 'A', 5, [0, 0, 0, 0, 0], [0, 0, 0, 0], [20, 30, 250, 2, 30, 90]),
    ath('4', 'FB', 'A', 10, [0, 0, 0, 0, 0], [150, 600, 5, 30], [25, 30, 200, 1, 20, 150]),
    ath('5', 'OT', 'A', 10, [0, 0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0, 0, 0]),
    ath('6', 'WR', 'B', 2, [0, 0, 0, 0, 0], [0, 0, 0, 0], [1, 1, 5, 0, 5, 0]),
  ],
};

test('compact keeps offensive skill players and folds FB into RB', () => {
  const ps = X.compact(raw);
  assert.deepEqual(ps.map((p) => p.pos), ['QB', 'WR', 'TE', 'RB', 'WR']);
  const wr = ps.find((p) => p.id === '2');
  assert.deepEqual(wr.re, [60, 90, 900, 6, 50, 300]);
  assert.equal(wr.gp, 10);
});

test('per-game numbers, target share and split', () => {
  const ps = X.compact(raw), wr = ps.find((p) => p.id === '2'), te = ps.find((p) => p.id === '3');
  assert.equal(X.perGame(wr.re[2], wr), 90);
  assert.equal(X.perGame(te.re[2], te), 50); // averaged over the 5 games played, not the team's 10
  assert.equal(X.teamTargets(ps, 'A'), 150);
  const tgtShare = X.COLS.WR[1][2](wr, { targets: 150 });
  assert.equal(tgtShare, 60);
  const split = X.targetSplit(ps, 'A');
  assert.equal(split.WR, 0.6); assert.equal(split.TE, 0.2); assert.equal(split.RB, 0.2);
});

test('headline number and who counts as involved', () => {
  const ps = X.compact(raw), by = Object.fromEntries(ps.map((p) => [p.id, p]));
  assert.equal(X.primary(by[1]), 250);
  assert.equal(X.primary(by[4]), 80); // rushing plus receiving yards for backs
  assert.ok(X.involved(by[2]));
  assert.ok(!X.involved({ ...by[6], re: [0, 1, 0, 0, 0, 0], gp: 2 }));
  assert.ok(X.COLS.RB[4][2](by[4]) === 6);
});

test('game log parsing, newest first', () => {
  const log = X.parseLog({
    names: ['receptions', 'receivingTargets', 'receivingYards'],
    events: { e1: { week: 1, atVs: 'vs', opponent: 'DAL', gameResult: 'W', score: '24-20' }, e2: { week: 2, atVs: '@', opponent: { abbreviation: 'NYG' } } },
    seasonTypes: [{ displayName: '2026 Regular Season', categories: [{ events: [{ eventId: 'e1', stats: ['5', '8', '1,012'] }, { eventId: 'e2', stats: ['3', '4', '40'] }] }] }],
  });
  assert.deepEqual(log.map((r) => r.week), [2, 1]);
  assert.equal(log[1].s.receivingYards, 1012);
  assert.equal(log[0].opp, '@ NYG');
  assert.equal(log[1].result, 'W 24-20');
  assert.equal(X.logYards('WR', log[1].s), 1012);
});

test('prop rating: projection, opponent adjustment and hit rate', () => {
  // Ten games of receiving yards, newest first.
  const yards = [80, 75, 90, 60, 85, 70, 95, 65, 88, 72];
  const log = yards.map((v) => ({ s: { receivingYards: v } }));
  const lg = { passYds: 220 };
  const avg = X.rateProp({ log, typeId: 13, line: 70.5, opp: { passYds: 220 }, lg });
  assert.equal(avg.factor, 1);
  assert.equal(avg.hits, 7); assert.equal(avg.n, 10); assert.equal(avg.hits5, 4);
  assert.ok(avg.pOver > 0.6 && avg.pOver < 0.85, `pOver ${avg.pOver}`);
  assert.ok(!avg.suspect && !avg.fringe);
  // A defence that allows 30% more passing yards lifts the projection by half of that, 15%.
  const soft = X.rateProp({ log, typeId: 13, line: 70.5, opp: { passYds: 286 }, lg });
  assert.ok(Math.abs(soft.factor - 1.15) < 1e-9);
  assert.ok(soft.pOver > avg.pOver);
  // The adjustment is capped at ±15% however extreme the defence.
  assert.equal(X.oppFactor({ passYds: 1000 }, lg, 13).f, 1.15);
  assert.equal(X.oppFactor({ passYds: 0 }, lg, 13).f, 0.85);
  // A line far from form is flagged; a tiny yardage line is a fringe role.
  assert.ok(X.rateProp({ log, typeId: 13, line: 120.5, opp: null, lg }).suspect);
  assert.ok(X.rateProp({ log, typeId: 13, line: 9.5, opp: null, lg }).fringe);
  assert.ok(!X.rateProp({ log: log.map(() => ({ s: { rushingAttempts: 12 } })), typeId: 11, line: 10.5, opp: null, lg }).fringe);
  // Too few games to say anything.
  assert.equal(X.rateProp({ log: log.slice(0, 2), typeId: 13, line: 70.5, opp: null, lg }), null);
});

test('one huge game cannot carry a line the player rarely clears', () => {
  const carries = [18, 16, 3, 4, 2, 5, 3, 4, 5, 4];
  const r = X.rateProp({ log: carries.map((v) => ({ s: { rushingAttempts: v } })), typeId: 11, line: 5.5, opp: null, lg: {} });
  assert.ok(r.pOver < r.pModel, 'hit rate pulls the estimate down');
});

test('duo: always two different players, stacked when a passing partner is close behind', () => {
  const c = (pid, team, pos, score, eligible = true) => ({ pid, team, pos, score, eligible });
  const plain = X.pickDuo([c('a', 'T1', 'RB', 80), c('a', 'T1', 'RB', 90), c('b', 'T2', 'WR', 70), c('z', 'T3', 'WR', 99, false)]);
  assert.deepEqual(plain.duo.map((x) => [x.pid, x.score]), [['a', 90], ['b', 70]]);
  assert.equal(plain.stack, false);
  const stacked = X.pickDuo([c('qb', 'T1', 'QB', 80), c('wr2', 'T2', 'WR', 70), c('wr1', 'T1', 'WR', 66)]);
  assert.deepEqual(stacked.duo.map((x) => x.pid), ['qb', 'wr1']);
  assert.equal(stacked.stack, true);
});

test('defence vs position learns from game logs and only from earlier weeks', () => {
  const log = (vals) => vals.map((v, i) => ({ week: i + 1, oppId: i === 3 ? 'SOFT' : 'X' + i, s: { receivingYards: v } }));
  const entries = [{ pos: 'WR', log: log([50, 50, 50, 150]) }, { pos: 'WR', log: log([60, 60, 60, 180]) }];
  const all = X.buildDvp(entries);
  assert.ok(all.SOFT.WR.raw > 1 && all.SOFT.WR.n === 2);
  assert.equal(X.buildDvp(entries, 4).SOFT, undefined); // week 4 not yet played
});

test('teammates out: only fresh absences open up volume', () => {
  const p = (id, pos, gp, tgt) => ({ id, short: id, pos, gp, pa: [0, 0, 0, 0, 0], ru: [0, 0, 0, 0], re: [0, tgt, 0, 0, 0, 0] });
  const team = [p('me', 'WR', 10, 60), p('star', 'WR', 10, 90), p('te', 'TE', 10, 50), p('longgone', 'WR', 3, 30)];
  const fresh = X.opportunity(team[0], team, new Set(['star']));
  assert.ok(Math.abs(fresh.vol - 9 * (6 / 21)) < 1e-9 && fresh.names[0] === 'star');
  assert.equal(X.opportunity(team[0], team, new Set(['longgone'])).vol, 0);
});

test('breakout: big-game chance rises with how far the line sits above recent games', () => {
  const log = [50, 40, 60, 50, 70, 80].map((v) => ({ s: { receivingYards: v } }));
  const b = X.breakout({ log, typeId: 13, line: 75.5 });
  assert.equal(b.recent, 50); assert.ok(Math.abs(b.ratio - 1.51) < 1e-9);
  assert.ok(Math.abs(b.p - 0.5) < 0.02, `${b.p}`);
  assert.equal(b.target, 70); assert.ok(b.meaningful); assert.ok(!b.roleChange);
  assert.ok(X.bigChance(2) > X.bigChance(1.3) && X.bigChance(1.3) > X.bigChance(1));
  // A backup who barely played gets a capped ratio and is flagged as a role change.
  const backup = X.breakout({ log: [0, 2, 0, 5].map((v) => ({ s: { passingYards: v } })), typeId: 8, line: 190.5 });
  assert.ok(backup.roleChange && backup.ratio === 4);
  // Small lines don't count; two different players come back.
  assert.ok(!X.breakout({ log, typeId: 13, line: 30.5 }).meaningful);
  const c = (pid, p) => ({ pid, b: { meaningful: true, p } });
  assert.deepEqual(X.pickBreakouts([c('a', 0.6), c('a', 0.9), c('b', 0.7), c('c', 0.5)]).map((x) => x.pid), ['a', 'b']);
});
