import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyReviewTier, compileReviewGlob } from './bin/review-tiers.mjs';
import { USER } from './fixtures/pulls.mjs';

const policy = {
  none: ['**/*.md', 'docs/**'].map(compileReviewGlob),
  single: ['scripts/**', '**/*.test.mjs'].map(compileReviewGlob),
  labelActor: USER.login.toLowerCase(),
};

test('SC1: highest file tier wins, including overlapping globs and an empty diff', () => {
  for (const [files, expected] of [
    [['README.md'], 'none'],
    [['README.md', 'scripts/a.mjs'], 'single'],
    [['scripts/a.mjs', 'bin/b.mjs'], 'full'],
    [['scripts/README.md'], 'single'],
    [['docs/nested/notes.txt'], 'none'],
    [[], 'full'],
  ]) assert.equal(classifyReviewTier({ files, policy }).tier, expected, JSON.stringify(files));
});

test('SC2: only active labels applied by the trusted user override files, newest first', () => {
  const event = (id, name, actor = USER, event = 'labeled') => ({ id, label: { name }, actor, event });
  const exempt = event(1, '审查:免审');
  const single = event(2, '审查:单审');
  const full = event(3, '审查:单审+e2e');
  const otherUser = { login: 'OtherUser', type: 'User' };
  const tier = (...events) => classifyReviewTier({ files: ['bin/a.mjs'], events, policy }).tier;
  assert.equal(tier(exempt), 'none');
  assert.equal(tier({ ...exempt, actor: otherUser }), 'full');
  assert.equal(tier({ ...exempt, actor: { ...USER, type: 'Bot' } }), 'full');
  assert.equal(tier(full, single), 'full');
  assert.equal(tier(full, single, event(4, full.label.name, otherUser, 'unlabeled')), 'single');
  assert.equal(tier(exempt, event(4, exempt.label.name, otherUser, 'unlabeled'),
    event(5, exempt.label.name, otherUser)), 'full');
});
