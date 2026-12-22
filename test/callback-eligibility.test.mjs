import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assessCallbackEligibility,
  prioritizeCallbackIssues,
} from '../src/callback-eligibility.mjs';
import { calculateVerdict } from '../src/release-verdict.mjs';

const fix = (key, completionAttestationStatus = 'active') => ({
  key,
  status: 'Done',
  statusCategory: 'done',
  resolution: null,
  fixVersions: [{ name: '1.0.0', released: true }],
  completionAttestationStatus,
});

const eligibleIssue = (overrides = {}) => ({
  id: '10001',
  key: 'RL-1',
  priority: 'High',
  createdAt: '2026-01-01T00:00:00.000Z',
  verdict: 'Fix Released',
  callbackEligibility: {
    readinessState: 'eligible',
    readinessReason: 'Verified release evidence.',
  },
  ...overrides,
});

test('makes a verified, fully released customer issue eligible using the evidence engine verdict', () => {
  const verdict = calculateVerdict(
    [fix('ENG-1')],
    { requireCompletionAttestation: true }
  );
  const eligibility = assessCallbackEligibility({
    verdict,
    customerRelationship: 'verified',
  });

  assert.equal(eligibility.readinessState, 'eligible');
  assert.match(eligibility.readinessReason, /every confirmed fix as fully released/);
  assert.match(eligibility.readinessReason, /active Release Loop completion attestation/);
});

test('keeps Partial, Not Released, and Unverified evidence out of the eligible state', () => {
  const partialVerdict = calculateVerdict(
    [fix('ENG-1'), fix('ENG-2', 'missing')],
    { requireCompletionAttestation: true }
  );
  const partial = assessCallbackEligibility({
    verdict: partialVerdict,
    customerRelationship: 'verified',
  });
  const notReleased = assessCallbackEligibility({
    verdict: { verdict: 'Not Released', reason: 'No released fix versions.' },
    customerRelationship: 'verified',
  });
  const unverified = assessCallbackEligibility({
    verdict: calculateVerdict([], { requireCompletionAttestation: true }),
    customerRelationship: 'verified',
  });

  assert.equal(partial.readinessState, 'ineligible');
  assert.match(partial.readinessReason, /Partial/);
  assert.equal(notReleased.readinessState, 'ineligible');
  assert.match(notReleased.readinessReason, /Not Released/);
  assert.equal(unverified.readinessState, 'unverified');
  assert.match(unverified.readinessReason, /No linked engineering issue/);
});

test('stale evidence remains unverified and cannot be promoted by eligibility', () => {
  const verdict = calculateVerdict(
    [fix('ENG-1', 'stale')],
    { requireCompletionAttestation: true }
  );
  const eligibility = assessCallbackEligibility({
    verdict,
    customerRelationship: 'verified',
  });

  assert.equal(verdict.verdict, 'Unverified');
  assert.equal(eligibility.readinessState, 'unverified');
  assert.match(eligibility.readinessReason, /stale|re-attested/i);
});

test('missing or invalid customer relationship evidence blocks callback eligibility', () => {
  const verdict = { verdict: 'Fix Released', reason: 'All fixes are released.' };
  const missing = assessCallbackEligibility({
    verdict,
    customerRelationship: 'unverified',
  });
  const invalid = assessCallbackEligibility({
    verdict,
    customerRelationship: 'invalid',
  });

  assert.equal(missing.readinessState, 'unverified');
  assert.match(missing.readinessReason, /could not be verified/);
  assert.equal(invalid.readinessState, 'ineligible');
  assert.match(invalid.readinessReason, /not a valid designated customer issue/);
});

test('missing relationship status defaults to unverified rather than assuming eligibility', () => {
  const eligibility = assessCallbackEligibility({
    verdict: { verdict: 'Fix Released', reason: 'All fixes are released.' },
  });

  assert.equal(eligibility.readinessState, 'unverified');
});

test('orders eligible issues by Jira priority, oldest creation time, then issue key', () => {
  const queue = prioritizeCallbackIssues([
    eligibleIssue({ id: '1', key: 'RL-9', priority: 'High', createdAt: '2026-01-01T00:00:00Z' }),
    eligibleIssue({ id: '2', key: 'RL-2', priority: 'Highest', createdAt: '2026-01-02T00:00:00Z' }),
    eligibleIssue({ id: '3', key: 'RL-1', priority: 'High', createdAt: '2025-12-01T00:00:00Z' }),
    eligibleIssue({ id: '4', key: 'RL-3', priority: 'High', createdAt: '2025-12-01T00:00:00Z' }),
  ]);

  assert.deepEqual(queue.map((issue) => issue.key), [
    'RL-2',
    'RL-1',
    'RL-3',
    'RL-9',
  ]);
  assert.deepEqual(queue.map((issue) => issue.priorityRank), [1, 2, 3, 4]);
});

test('uses Jira search priority order when available, while keeping missing priority last', () => {
  const queue = prioritizeCallbackIssues([
    eligibleIssue({ key: 'RL-1', priority: 'High', jiraSearchOrder: 1 }),
    eligibleIssue({ key: 'RL-3', priority: null, jiraSearchOrder: 0 }),
    eligibleIssue({ key: 'RL-2', priority: 'Custom urgent', jiraSearchOrder: 0 }),
  ]);

  assert.deepEqual(queue.map((issue) => issue.key), ['RL-2', 'RL-1', 'RL-3']);
});

test('places unknown and missing Jira priorities after standard priorities with clear reasons', () => {
  const queue = prioritizeCallbackIssues([
    eligibleIssue({ key: 'RL-3', priority: null }),
    eligibleIssue({ key: 'RL-2', priority: 'Custom urgent' }),
    eligibleIssue({ key: 'RL-1', priority: 'High' }),
  ]);

  assert.deepEqual(queue.map((issue) => issue.key), ['RL-1', 'RL-2', 'RL-3']);
  assert.match(queue[1].priorityReason, /alphabetically after standard priorities/);
  assert.match(queue[2].priorityReason, /priority is missing/);
  assert.equal(queue[2].priorityRank, 3);
});

test('sorts missing or invalid creation timestamps after valid timestamps and still breaks ties by issue key', () => {
  const queue = prioritizeCallbackIssues([
    eligibleIssue({ key: 'RL-3', createdAt: 'invalid date' }),
    eligibleIssue({ key: 'RL-2', createdAt: null }),
    eligibleIssue({ key: 'RL-9', createdAt: '2025-01-01T00:00:00Z' }),
  ]);

  assert.deepEqual(queue.map((issue) => issue.key), ['RL-9', 'RL-2', 'RL-3']);
});

test('never includes ineligible or unverified issues in the callback queue', () => {
  const queue = prioritizeCallbackIssues([
    eligibleIssue({ key: 'RL-1' }),
    eligibleIssue({
      key: 'RL-2',
      callbackEligibility: { readinessState: 'ineligible', readinessReason: 'Partial.' },
    }),
    eligibleIssue({
      key: 'RL-3',
      callbackEligibility: { readinessState: 'unverified', readinessReason: 'Evidence unavailable.' },
    }),
  ]);

  assert.deepEqual(queue.map((issue) => issue.key), ['RL-1']);
});
