import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CALLBACK_LIFECYCLE_STAGES,
  CALLBACK_READINESS_STATES,
  CALLBACK_RELEASE_VERDICTS,
  validateCallbackRecord,
} from '../src/release-callback-contract.mjs';

const validRecord = (overrides = {}) => ({
  projectKey: 'RL',
  customerIssueId: '10001',
  lifecycleStage: 'Ready',
  readinessState: 'eligible',
  readinessReason: 'Current evidence meets release requirements.',
  evidenceFingerprint: 'a'.repeat(64),
  verdict: 'Fix Released',
  draftRevision: 0,
  priorityRank: 1,
  priorityReason: 'Highest Jira priority.',
  createdActor: 'admin-account-id',
  createdAtMs: 1_798_000_000_000,
  updatedActor: 'admin-account-id',
  updatedAtMs: 1_798_000_000_000,
  stateVersion: 0,
  latestAuditEventKey: 'release-loop:callback-event:v1:RL:10001:1',
  ...overrides,
});

test('defines the complete callback lifecycle, readiness, and verdict values', () => {
  assert.deepEqual(CALLBACK_LIFECYCLE_STAGES, [
    'Ready',
    'Draft prepared',
    'Approved',
    'Contacted',
    'Customer resolved',
  ]);
  assert.deepEqual(CALLBACK_READINESS_STATES, [
    'eligible',
    'ineligible',
    'unverified',
  ]);
  assert.deepEqual(CALLBACK_RELEASE_VERDICTS, [
    'Fix Released',
    'Partial',
    'Unverified',
    'Not Released',
  ]);
});

test('accepts a complete callback record and keeps stage separate from readiness', () => {
  const record = validRecord({
    lifecycleStage: 'Approved',
    readinessState: 'ineligible',
    draftRevision: 1,
  });

  assert.equal(validateCallbackRecord(record), record);
});

test('accepts every defined lifecycle, readiness, and verdict value', () => {
  for (const lifecycleStage of CALLBACK_LIFECYCLE_STAGES) {
    for (const readinessState of CALLBACK_READINESS_STATES) {
      for (const verdict of CALLBACK_RELEASE_VERDICTS) {
        assert.doesNotThrow(() => validateCallbackRecord(validRecord({
          lifecycleStage,
          readinessState,
          verdict,
          draftRevision: lifecycleStage === 'Ready' ? 0 : 1,
        })));
      }
    }
  }
});

test('requires an object with every callback field present', () => {
  for (const record of [null, [], {}]) {
    assert.throws(() => validateCallbackRecord(record), /record|projectKey/);
  }

  for (const field of Object.keys(validRecord())) {
    const record = validRecord();
    delete record[field];
    assert.throws(
      () => validateCallbackRecord(record),
      new RegExp(field)
    );
  }
});

test('accepts Forge BIGINT values returned as decimal strings', () => {
  assert.doesNotThrow(() => validateCallbackRecord(validRecord({
    createdAtMs: '1798000000000',
    updatedAtMs: '1798000000001',
    stateVersion: '9223372036854775807',
  })));
});

test('rejects invalid lifecycle, readiness, and verdict values', () => {
  for (const [field, value] of [
    ['lifecycleStage', 'Queued'],
    ['readinessState', 'ready'],
    ['verdict', 'Released'],
  ]) {
    assert.throws(
      () => validateCallbackRecord(validRecord({ [field]: value })),
      new RegExp(field)
    );
  }
});

test('rejects malformed or oversized identity, fingerprint, actor, and audit keys', () => {
  for (const [field, value] of [
    ['projectKey', ''],
    ['customerIssueId', '1'.repeat(256)],
    ['evidenceFingerprint', 'g'.repeat(64)],
    ['evidenceFingerprint', 'a'.repeat(63)],
    ['createdActor', ' '],
    ['latestAuditEventKey', 'e'.repeat(769)],
  ]) {
    assert.throws(
      () => validateCallbackRecord(validRecord({ [field]: value })),
      new RegExp(field)
    );
  }
});

test('requires non-empty text reasons within the Forge SQL TEXT limit', () => {
  assert.throws(
    () => validateCallbackRecord(validRecord({ readinessReason: ' ' })),
    /readinessReason/
  );
  assert.throws(
    () => validateCallbackRecord(validRecord({
      priorityReason: 'x'.repeat(65_536),
    })),
    /priorityReason/
  );
});

test('enforces integer ranges and a positive draft revision after Ready', () => {
  for (const [field, value] of [
    ['draftRevision', -1],
    ['draftRevision', 1.5],
    ['draftRevision', 2_147_483_648],
    ['priorityRank', 0],
    ['priorityRank', 2_147_483_648],
  ]) {
    assert.throws(
      () => validateCallbackRecord(validRecord({ [field]: value })),
      new RegExp(field)
    );
  }
  assert.throws(
    () => validateCallbackRecord(validRecord({
      lifecycleStage: 'Draft prepared',
      draftRevision: 0,
    })),
    /draftRevision/
  );
});

test('rejects invalid timestamps and state versions', () => {
  for (const [field, value] of [
    ['createdAtMs', -1],
    ['createdAtMs', 1.5],
    ['updatedAtMs', '01'],
    ['updatedAtMs', 'not-a-number'],
    ['stateVersion', -1],
    ['stateVersion', '9223372036854775808'],
  ]) {
    assert.throws(
      () => validateCallbackRecord(validRecord({ [field]: value })),
      new RegExp(field)
    );
  }
});
