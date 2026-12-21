import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calculateVerdict,
  deduplicateSearchIssues,
  filterCustomerIssues,
  getLinkedIssues,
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

test('duplicate search pages preserve embedded linked status for safe fallback', () => {
  const [issue] = deduplicateSearchIssues([
    {
      key: 'SUP-30',
      fields: {
        issuelinks: [{ outwardIssue: { key: 'ENG-30' } }],
      },
    },
    {
      key: 'SUP-30',
      fields: {
        issuelinks: [{
          inwardIssue: {
            key: 'ENG-30',
            fields: { status: { name: 'In Progress' } },
          },
        }],
      },
    },
  ]);

  assert.equal(getLinkedIssues(issue)[0].statusName, 'In Progress');
});

test('classifies same-type issues only by explicit per-issue designation', () => {
  const issues = [
    { id: '1', key: 'SUP-1', fields: { issuetype: { id: '10001', name: 'Bug' } } },
    { id: '2', key: 'ENG-1', fields: { issuetype: { id: '10001', name: 'Bug' } } },
    { id: '3', key: 'SUP-2', fields: { issuetype: { id: '10001', name: 'Bug' } } },
  ];

  assert.deepEqual(
    filterCustomerIssues(issues, ['1', '3']).map((issue) => issue.key),
    ['SUP-1', 'SUP-2']
  );
});

test('a reciprocal linked engineering issue is not a primary entry unless separately designated', () => {
  const issues = [
    {
      id: '1',
      key: 'SUP-1',
      fields: { issuelinks: [{ outwardIssue: { key: 'ENG-1' } }] },
    },
    {
      id: '2',
      key: 'ENG-1',
      fields: { issuelinks: [{ inwardIssue: { key: 'SUP-1' } }] },
    },
  ];

  assert.deepEqual(
    filterCustomerIssues(issues, ['1']).map((issue) => issue.key),
    ['SUP-1']
  );
});

test('finds linked issues in either Jira link direction and removes duplicate links', () => {
  const linked = getLinkedIssues({
    fields: {
      issuelinks: [
        { inwardIssue: { key: 'ENG-1' }, type: { name: 'relates to' } },
        { outwardIssue: { key: 'ENG-2' }, type: { name: 'blocks' } },
        {
          inwardIssue: {
            key: 'ENG-1',
            fields: { status: { name: 'Done' }, summary: 'Engineering fix' },
          },
          type: { name: 'relates to' },
        },
      ],
    },
  });

  assert.deepEqual(linked.map((issue) => issue.key), ['ENG-1', 'ENG-2']);
  assert.equal(linked[0].statusName, 'Done');
  assert.equal(linked[0].summary, 'Engineering fix');
});

test('marks a mix of released and unreleased confirmed fixes as partial', () => {
  const result = calculateVerdict([
    fix('ENG-4', true),
    fix('ENG-5', false),
  ]);
  assert.equal(result.verdict, 'Partial');
  assert.match(result.reason, /ENG-5/);
});

test('RL-3 is Partial when RL-4 is released and approved and confirmed RL-5 is unreleased', () => {
  const linkedFixes = [
    {
      ...fix('RL-4', true, { completionAttestationStatus: 'active' }),
      confirmed: true,
    },
    {
      ...fix('RL-5', false, { completionAttestationStatus: 'missing' }),
      confirmed: true,
    },
  ];
  const result = calculateVerdict(
    linkedFixes.filter((linkedFix) => linkedFix.confirmed),
    { requireCompletionAttestation: true }
  );

  assert.equal(result.verdict, 'Partial');
  assert.match(result.reason, /RL-5/);
});

test('RL-3 does not count unconfirmed RL-5 when computing its verdict', () => {
  const linkedFixes = [
    {
      ...fix('RL-4', true, { completionAttestationStatus: 'active' }),
      confirmed: true,
    },
    {
      ...fix('RL-5', false, { completionAttestationStatus: 'missing' }),
      confirmed: false,
    },
  ];
  const result = calculateVerdict(
    linkedFixes.filter((linkedFix) => linkedFix.confirmed),
    { requireCompletionAttestation: true }
  );

  assert.equal(result.verdict, 'Fix Released');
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

test('requires a successful resolution even when status is Done and version is released', () => {
  for (const resolution of [null, 'Not set']) {
    const result = calculateVerdict([fix('ENG-9', true, { resolution })]);
    assert.equal(result.verdict, 'Not Released');
    assert.match(result.reason, /Resolution is not set/);
    assert.match(result.reason, /Done status alone is not sufficient/);
  }
});

test('returns unverified when confirmed-fix evidence cannot be accessed', () => {
  assert.equal(
    calculateVerdict([fix('ENG-8', true, { error: 'HTTP 403' })]).verdict,
    'Unverified'
  );
});

test('requires an active completion attestation for a released verdict while allowing null Resolution', () => {
  const result = calculateVerdict([
    fix('ENG-10', true, {
      resolution: null,
      completionAttestationStatus: 'active',
    }),
  ], { requireCompletionAttestation: true });

  assert.equal(result.verdict, 'Fix Released');
  assert.match(result.reason, /active Release Loop completion attestation/);
  assert.match(result.reason, /does not assert that Jira Resolution is set/);
  assert.doesNotMatch(result.reason, /successful resolution/i);
});

test('current demo evidence keeps RL-3 released and RL-1 unverified without a confirmed fix', () => {
  const released = calculateVerdict([
    fix('RL-4', true, {
      resolution: null,
      completionAttestationStatus: 'active',
    }),
    fix('RL-5', true, {
      resolution: null,
      completionAttestationStatus: 'active',
    }),
  ], { requireCompletionAttestation: true });

  assert.equal(released.verdict, 'Fix Released');
  assert.equal(calculateVerdict([]).verdict, 'Unverified');
});

test('reports Partial when a released fix coexists with a missing attestation', () => {
  const result = calculateVerdict([
    fix('ENG-11', true, { completionAttestationStatus: 'active' }),
    fix('ENG-12', true, { completionAttestationStatus: 'missing' }),
  ], { requireCompletionAttestation: true });

  assert.equal(result.verdict, 'Partial');
  assert.match(result.reason, /ENG-12.*no active Release Loop completion attestation/);
});

test('returns Unverified for missing or stale attestation when no fix is released', () => {
  for (const completionAttestationStatus of ['missing', 'stale']) {
    const result = calculateVerdict([
      fix('ENG-13', true, { completionAttestationStatus }),
    ], { requireCompletionAttestation: true });
    assert.equal(result.verdict, 'Unverified');
  }
});

test('returns Not Released for a revoked attestation or unreleased current version', () => {
  assert.equal(
    calculateVerdict([
      fix('ENG-14', true, { completionAttestationStatus: 'revoked' }),
    ], { requireCompletionAttestation: true }).verdict,
    'Not Released'
  );
  assert.equal(
    calculateVerdict([
      fix('ENG-15', false, { completionAttestationStatus: 'active' }),
    ], { requireCompletionAttestation: true }).verdict,
    'Not Released'
  );
});

test('a contradictory Jira Resolution prevents an attested fix from being released', () => {
  const result = calculateVerdict([
    fix('ENG-18', true, {
      resolution: 'Duplicate',
      completionAttestationStatus: 'active',
    }),
  ], { requireCompletionAttestation: true });

  assert.equal(result.verdict, 'Not Released');
  assert.match(result.reason, /Duplicate/);
});

test('does not let inaccessible evidence hide a released fix', () => {
  const result = calculateVerdict([
    fix('ENG-16', true, { completionAttestationStatus: 'active' }),
    fix('ENG-17', true, {
      error: 'Jira unavailable',
      completionAttestationStatus: 'unavailable',
    }),
  ], { requireCompletionAttestation: true });

  assert.equal(result.verdict, 'Unverified');
  assert.match(result.reason, /ENG-17/);
});
