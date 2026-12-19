import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calculateVerdict,
  deduplicateSearchIssues,
} from '../src/release-verdict.mjs';

const fix = (key, released, overrides = {}) => ({
  key,
  status: 'Done',
  statusCategory: 'done',
  resolution: 'Fixed',
  fixVersions: [{ name: released ? '1.0.0' : '2.0.0', released }],
  ...overrides,
});

test('requires a human-confirmed fix relationship', () => {
  assert.equal(calculateVerdict([]).verdict, 'Unverified');
});

test('marks one completed fix in a released version as ready', () => {
  const result = calculateVerdict([fix('ENG-2', true)]);
  assert.equal(result.verdict, 'Fix Released');
  assert.deepEqual(result.releasedVersions, ['1.0.0']);
});

test('deduplicates released version names across multiple confirmed fixes', () => {
  const result = calculateVerdict([
    fix('ENG-2', true),
    fix('ENG-3', true),
  ]);
  assert.equal(result.verdict, 'Fix Released');
  assert.deepEqual(result.releasedVersions, ['1.0.0']);
});

test('keeps one customer issue entry while preserving its multiple linked fixes', () => {
  const issues = deduplicateSearchIssues([
    {
      key: 'SUP-20',
      fields: {
        summary: 'Customer report',
        issuelinks: [{ outwardIssue: { key: 'ENG-20' } }],
      },
    },
    {
      key: 'SUP-20',
      fields: {
        summary: 'Customer report',
        issuelinks: [{ inwardIssue: { key: 'ENG-21' } }],
      },
    },
  ]);

  assert.equal(issues.length, 1);
  assert.deepEqual(
    issues[0].fields.issuelinks.map((link) =>
      link.inwardIssue?.key || link.outwardIssue?.key
    ),
    ['ENG-20', 'ENG-21']
  );
});

test('marks a mix of released and unreleased confirmed fixes as partial', () => {
  const result = calculateVerdict([
    fix('ENG-4', true),
    fix('ENG-5', false),
  ]);
  assert.equal(result.verdict, 'Partial');
  assert.match(result.reason, /ENG-5/);
});

test('does not mark an unreleased confirmed fix as ready', () => {
  assert.equal(calculateVerdict([fix('ENG-5', false)]).verdict, 'Not Released');
});

test('does not count duplicate or cancelled resolutions as successful', () => {
  assert.equal(
    calculateVerdict([fix('ENG-6', true, { resolution: 'Duplicate' })]).verdict,
    'Not Released'
  );
  assert.equal(
    calculateVerdict([fix('ENG-7', true, { resolution: 'Cancelled' })]).verdict,
    'Not Released'
  );
});

test('returns unverified when confirmed-fix evidence cannot be accessed', () => {
  assert.equal(
    calculateVerdict([fix('ENG-8', true, { error: 'HTTP 403' })]).verdict,
    'Unverified'
  );
});
