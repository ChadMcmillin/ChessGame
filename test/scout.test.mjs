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
