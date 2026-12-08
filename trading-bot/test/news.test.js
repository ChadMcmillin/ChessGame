import test from 'node:test';
import assert from 'node:assert/strict';
import * as N from '../src/news.js';

test('headline direction', () => {
  assert.ok(N.sentiment('Nvidia beats estimates and raises full-year guidance') >= 3);
  assert.ok(N.sentiment('AMD downgraded to underperform, price target cut') <= -3);
  assert.ok(N.sentiment('Apple faces EU antitrust probe') < 0);
  assert.equal(N.sentiment('Microsoft to hold annual shareholder meeting'), 0);
});

test('market wraps count for little; specific stories count fully', () => {
  assert.equal(N.specificity(['NVDA']), 1);
  assert.equal(N.specificity(['NVDA', 'AMD', 'AVGO']), 0.6);
  assert.equal(N.specificity(Array(12).fill('X')), 0.1);
});

test('news score: only published headlines, fading with age, earnings flagged', () => {
  const t0 = Date.parse('2026-12-08T15:00:00Z');
  const items = [
    { id: '1', t: t0, headline: 'Nvidia beats estimates', summary: '', symbols: ['NVDA'] },
    { id: '2', t: t0 + 30 * 60000, headline: 'Nvidia downgraded', summary: '', symbols: ['NVDA'] },
    { id: '3', t: t0 - 60 * 60000, headline: 'Nvidia third-quarter results top revenue forecasts', summary: '', symbols: ['NVDA'] },
  ].map(N.scoreItem);
  const at = N.newsFor(items, 'NVDA', t0 + 60000);
  assert.ok(at.score > 1.2 && at.score < 1.5 + 0.5); // the later downgrade is not visible yet
  assert.equal(at.latest.id, '1');
  assert.equal(at.earnings, true);
  const later = N.newsFor(items, 'NVDA', t0 + 31 * 60000);
  assert.equal(later.latest.id, '2');
  assert.ok(later.score < at.score);
  assert.equal(N.newsFor(items, 'AMD', t0 + 60000).score, 0);
});
