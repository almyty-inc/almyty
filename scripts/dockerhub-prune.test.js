'use strict';

// The keep/delete decision of scripts/dockerhub-prune.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { planPrune } = require('./dockerhub-prune');

const SIG = `sha256-${'a'.repeat(64)}.sig`;
const ATT = `sha256-${'b'.repeat(64)}.att`;

// `<env>-<sha>` tags, newest first by last_updated (day n of December).
function shaTags(env, count) {
  return Array.from({ length: count }, (_, i) => ({
    name: `${env}-${(0x1000000 + i).toString(16)}`,
    last_updated: new Date(Date.UTC(2026, 11, count - i)).toISOString(),
  }));
}

test('keeps the moving tags latest, dev, staging and prod', () => {
  const tags = ['latest', 'dev', 'staging', 'prod'].map((name) => ({ name }));
  const { keep, del } = planPrune(tags, 10);
  assert.deepEqual([...keep].sort(), ['dev', 'latest', 'prod', 'staging']);
  assert.deepEqual(del, []);
});

test('keeps semver release tags', () => {
  const tags = ['0', '0.2', '0.2.58'].map((name) => ({ name }));
  const { keep, del } = planPrune(tags, 10);
  assert.deepEqual([...keep].sort(), ['0', '0.2', '0.2.58']);
  assert.deepEqual(del, []);
});

test('keeps only the newest keepSha <env>-<sha> tags per environment', () => {
  const dev = shaTags('dev', 5);
  const staging = shaTags('staging', 3);
  const prod = shaTags('prod', 1);
  // Shuffle so the order Docker Hub returns does not decide.
  const tags = [...dev, ...staging, ...prod].reverse();
  const { keep, del } = planPrune(tags, 2);

  assert.deepEqual(
    [...keep].sort(),
    [dev[0].name, dev[1].name, staging[0].name, staging[1].name, prod[0].name].sort(),
  );
  assert.deepEqual(del.sort(), [dev[2].name, dev[3].name, dev[4].name, staging[2].name].sort());
});

test('deletes cosign .sig/.att tags and unknown tags', () => {
  const tags = [{ name: 'latest' }, { name: SIG }, { name: ATT }, { name: 'feature-x' }, { name: 'v1.0.0' }];
  const { keep, del } = planPrune(tags, 10);
  assert.deepEqual([...keep], ['latest']);
  assert.deepEqual(del.sort(), [SIG, ATT, 'feature-x', 'v1.0.0'].sort());
});

test('every tag is either kept or deleted, never both', () => {
  const tags = [{ name: 'prod' }, { name: '0.2.58' }, ...shaTags('dev', 12), { name: SIG }];
  const { keep, del } = planPrune(tags, 10);
  assert.equal(keep.size + del.length, tags.length);
  for (const name of del) assert.equal(keep.has(name), false);
});

test('requiring the script runs nothing (no login, no exit)', () => {
  // Reaching this line at all shows the require above did not call
  // process.exit for the missing DOCKERHUB_* variables.
  assert.equal(typeof planPrune, 'function');
});
