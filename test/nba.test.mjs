import test from 'node:test';
import assert from 'node:assert/strict';
import * as N from '../js/nba.js';

test('NBA game log: split made-attempted cells, regular season only, newest first', () => {
  const log = N.parseLog({
    names: ['minutes', 'fieldGoalsMade-fieldGoalsAttempted', 'threePointFieldGoalsMade-threePointFieldGoalsAttempted', 'totalRebounds', 'assists', 'points'],
    events: { a: { gameDate: '2026-11-01T00:00Z', atVs: 'vs', opponent: { abbreviation: 'BOS' } }, b: { gameDate: '2026-11-03T00:00Z', atVs: '@', opponent: { abbreviation: 'NY' } }, p: { gameDate: '2026-10-10T00:00Z' } },
    seasonTypes: [
      { displayName: '2026-27 Regular Season', categories: [{ events: [{ eventId: 'b', stats: ['36', '9-20', '3-8', '7', '5', '25'] }] }, { events: [{ eventId: 'a', stats: ['0', '0-0', '0-0', '0', '0', '0'] }] }] },
      { displayName: '2026-27 Preseason', categories: [{ events: [{ eventId: 'p', stats: ['20', '4-9', '1-3', '2', '2', '10'] }] }] },
    ],
  });
  assert.deepEqual(log.map((r) => r.id), ['b', 'a']);
  assert.equal(log[0].s.fieldGoalsMade, 9); assert.equal(log[0].s.fieldGoalsAttempted, 20);
  assert.equal(log[0].opp, '@ NY');
  assert.equal(N.statOf(log[0].s, 90), 37); // points + rebounds + assists
});

test('lines vs games count only games played', () => {
  const log = [30, 0, 22, 28, 18].map((p, i) => ({ s: { minutes: p ? 34 : 0, points: p } }));
  const v = N.lineVsGames(log, 1, 24.5);
  assert.equal(v.n10, 4); assert.equal(v.over10, 2);
  assert.equal(v.avg10, 24.5);
});

test('team share uses per-game numbers, and implied points come from total and spread', () => {
  const ps = [{ id: 'a', team: 'T', gp: 20, pts: 30, fga: 20 }, { id: 'b', team: 'T', gp: 5, pts: 20, fga: 15 }, { id: 'c', team: 'T', gp: 20, pts: 70, fga: 60 }];
  const sb = N.shares(ps, ps[1]);
  assert.ok(Math.abs(sb.pts - 20 / 105) < 1e-9); // 20 a game against a team scoring 105 a game
  const g = { home: { id: 'H' }, away: { id: 'A' }, lines: { total: 230, spreadHome: -6 } };
  assert.equal(N.impliedPoints(g, 'H'), 118); assert.equal(N.impliedPoints(g, 'A'), 112);
});
