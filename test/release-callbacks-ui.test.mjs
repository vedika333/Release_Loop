import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  assertCompletionMutationSucceeded,
  getCompletionControlState,
} from '../src/frontend/release-callbacks/completion-attestation-ui.mjs';
import {
  assertCallbackMutationSucceeded,
  getCallbackActionAvailability,
  getCallbackEvidenceWarning,
  getCallbackQueueRows,
  hasUnsavedCallbackDraft,
  isCallbackEvidenceWarning,
} from '../src/frontend/release-callbacks/callback-queue-ui.mjs';

const controls = (overrides = {}) => getCompletionControlState({
  confirmed: true,
  status: 'missing',
  canManage: true,
  permissionStatus: 'allowed',
  ...overrides,
});

test('confirmed fix with no attestation shows approval controls to a project admin', () => {
  const state = controls();

  assert.equal(state.showSection, true);
  assert.equal(state.showControls, true);
  assert.equal(state.showRevoke, false);
  assert.equal(state.unavailableReason, null);
});

test('unconfirmed fix does not show completion controls', () => {
  const state = controls({ confirmed: false });

  assert.equal(state.showSection, false);
  assert.equal(state.showControls, false);
  assert.equal(state.showRevoke, false);
  assert.match(state.unavailableReason, /Confirm this linked engineering issue/);
});

test('project admin can manage an active attestation and revoke it', () => {
  const state = controls({ status: 'active' });

  assert.equal(state.showControls, true);
  assert.equal(state.showRevoke, true);
});

test('non-admin sees why completion controls are unavailable', () => {
  const state = controls({
    canManage: false,
    permissionStatus: 'denied',
  });

  assert.equal(state.showControls, false);
  assert.match(state.unavailableReason, /Project administrator permission is required/);
});

test('unverifiable permission does not expose completion controls', () => {
  const state = controls({
    canManage: false,
    permissionStatus: 'unavailable',
  });

  assert.equal(state.showControls, false);
  assert.match(state.unavailableReason, /could not be verified/);
});

test('unverifiable attestation state disables controls for an administrator', () => {
  const state = controls({ status: 'unavailable' });

  assert.equal(state.showControls, false);
  assert.match(state.unavailableReason, /saved evidence state can be verified/);
});

test('stale attestation can be re-attested or revoked by an administrator', () => {
  const state = controls({ status: 'stale' });

  assert.equal(state.showControls, true);
  assert.equal(state.showRevoke, true);
});

test('failed resolver response is surfaced instead of treated as success', () => {
  assert.throws(
    () => assertCompletionMutationSucceeded({ error: 'SQL write failed' }, 'approve'),
    /SQL write failed/
  );
  assert.throws(
    () => assertCompletionMutationSucceeded({ ok: false }, 'revoke'),
    /Could not revoke completion evidence/
  );
  assert.doesNotThrow(() =>
    assertCompletionMutationSucceeded({ ok: true }, 'approve')
  );
});

test('callback queue keeps backend priority order and loads workflow/audit data by issue ID', () => {
  const data = {
    customerIssues: [
      {
        id: '2',
        key: 'RL-2',
        priority: 'High',
        verdict: 'Partial',
        callbackEligibility: {
          readinessState: 'ineligible',
          readinessReason: 'A confirmed fix is not released.',
        },
      },
      {
        id: '1',
        key: 'RL-1',
        priority: 'Highest',
        verdict: 'Fix Released',
        callbackEligibility: {
          readinessState: 'eligible',
          readinessReason: 'All confirmed fixes are released.',
        },
      },
    ],
    callbackQueue: [
      {
        key: 'RL-1',
        priority: 'Highest',
        priorityRank: 1,
        priorityReason: 'Highest Jira priority.',
      },
    ],
  };
  const auditHistory = [{ eventType: 'CALLBACK_CREATED' }];
  const rows = getCallbackQueueRows(data, {
    '1': {
      record: { lifecycleStage: 'Draft prepared', priorityRank: 1 },
      auditHistory,
      loaded: true,
    },
    '2': { error: 'No callback record exists for this customer issue.' },
  });

  assert.deepEqual(rows.map((row) => row.key), ['RL-1', 'RL-2']);
  assert.equal(rows[0].priorityRank, 1);
  assert.equal(rows[0].workflow.lifecycleStage, 'Draft prepared');
  assert.deepEqual(rows[0].auditHistory, auditHistory);
  assert.equal(rows[1].workflowLoaded, true);
  assert.equal(rows[1].workflow, null);
});

test('callback actions are gated by backend readiness, lifecycle, permission, and in-flight state', () => {
  const eligibleIssue = {
    verdict: 'Fix Released',
    callbackEligibility: { readinessState: 'eligible' },
  };
  const readyRecord = { lifecycleStage: 'Ready' };

  assert.equal(getCallbackActionAvailability({
    issue: eligibleIssue,
    workflowLoaded: true,
    canManage: true,
  }).canCreate, true);
  assert.equal(getCallbackActionAvailability({
    issue: { ...eligibleIssue, verdict: 'Partial' },
    workflowLoaded: true,
    canManage: true,
  }).canCreate, false);
  assert.equal(getCallbackActionAvailability({
    issue: eligibleIssue,
    workflow: readyRecord,
    workflowLoaded: true,
    canManage: true,
    busy: true,
  }).canPrepareDraft, false);
  assert.equal(getCallbackActionAvailability({
    issue: eligibleIssue,
    workflow: readyRecord,
    workflowLoaded: true,
    canManage: false,
  }).canPrepareDraft, false);
  assert.equal(getCallbackActionAvailability({
    issue: eligibleIssue,
    workflow: { lifecycleStage: 'Contacted' },
    workflowLoaded: true,
    canManage: true,
  }).canRecordResolution, true);
});

test('callback approval and contact require the visible draft to match the saved revision', () => {
  assert.equal(hasUnsavedCallbackDraft({
    lifecycleStage: 'Draft prepared',
    draftContent: 'Saved draft.',
  }, 'Edited but not saved.'), true);
  assert.equal(hasUnsavedCallbackDraft({
    lifecycleStage: 'Approved',
    draftContent: 'Saved draft.',
  }, 'Saved draft.'), false);
  assert.equal(hasUnsavedCallbackDraft({
    lifecycleStage: 'Ready',
    draftContent: null,
  }, 'New draft.'), false);
});

test('callback queue surfaces evidence invalidation and does not treat resolver failures as success', () => {
  const invalidation = {
    eventType: 'CALLBACK_APPROVAL_INVALIDATED',
    details: { reason: 'Release evidence changed after approval.' },
  };
  assert.equal(
    getCallbackEvidenceWarning(
      { callbackEligibility: { readinessState: 'eligible' } },
      { lifecycleStage: 'Ready' },
      [invalidation]
    ),
    'Release evidence changed after approval.'
  );
  assert.equal(isCallbackEvidenceWarning('Callback approval was invalidated.'), true);
  assert.equal(isCallbackEvidenceWarning('Permission lookup failed.'), false);
  assert.match(
    getCallbackEvidenceWarning(
      {
        callbackEvidenceFingerprint: 'new-evidence',
        callbackEligibility: { readinessState: 'eligible' },
      },
      { evidenceFingerprint: 'saved-evidence', lifecycleStage: 'Draft prepared' }
    ),
    /differs from the saved callback snapshot/
  );
  assert.throws(
    () => assertCallbackMutationSucceeded({ error: 'Stale evidence.' }, 'approve'),
    /Stale evidence/
  );
  assert.doesNotThrow(() =>
    assertCallbackMutationSucceeded({ ok: true }, 'approve')
  );
});

test('issue panel uses the callbacks resource and resolver without the stale resource wiring', () => {
  const manifest = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
  const issuePanel = manifest.match(
    /  jira:issuePanel:\s*([\s\S]*?)\n  jira:projectPage:/
  )?.[1];

  assert.ok(issuePanel, 'jira:issuePanel module must exist');
  assert.match(issuePanel, /resource: release-callbacks\/entry/);
  assert.match(issuePanel, /function: callbacksfn/);
  assert.doesNotMatch(manifest, /resource: release-loop-panel\/entry/);
  assert.match(
    manifest,
    /path: src\/frontend\/release-callbacks\s+entry:\s+entry: release-callbacks\.jsx/
  );
  const callbacksFrontend = readFileSync(
    new URL('../src/frontend/release-callbacks/release-callbacks.jsx', import.meta.url),
    'utf8'
  );
  assert.match(callbacksFrontend, /invoke\('getIssueEvidence', \{ issueKey \}\)/);
  assert.match(callbacksFrontend, /setCustomerIssueDesignation/);
  assert.match(callbacksFrontend, /Engineering fix \(human-confirmed\)/);
  assert.match(callbacksFrontend, /Status unavailable:/);
  assert.doesNotMatch(callbacksFrontend, /invoke\('setCustomerIssueTypes'/);
  assert.match(callbacksFrontend, /Current issue evidence/);
});

test('project page routes to the callback queue and uses existing workflow resolvers', () => {
  const manifest = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
  const projectPage = manifest.match(
    /  jira:projectPage:\s*([\s\S]*?)\n\n  sql:/
  )?.[1];
  assert.ok(projectPage, 'jira:projectPage module must exist');
  assert.match(projectPage, /resource: release-callbacks\/entry/);
  assert.match(projectPage, /function: callbacksfn/);

  const entry = readFileSync(
    new URL('../src/frontend/release-callbacks/release-callbacks.jsx', import.meta.url),
    'utf8'
  );
  const queue = readFileSync(
    new URL('../src/frontend/release-callbacks/callback-queue.jsx', import.meta.url),
    'utf8'
  );
  assert.match(entry, /extension\.project\?\.key/);
  assert.match(entry, /<CallbackQueue projectKey=/);
  for (const resolverName of [
    'getCallbackData',
    'getCallbackWorkflowRecord',
    'createCallback',
    'prepareCallbackDraft',
    'approveCallbackDraft',
    'recordCallbackContact',
    'recordCallbackResolution',
  ]) {
    assert.match(queue, new RegExp(resolverName));
  }
  assert.match(queue, /assertCallbackMutationSucceeded/);
  assert.match(queue, /isCallbackEvidenceWarning/);
  assert.match(queue, /inFlightRows\.current\.has/);
  assert.match(queue, /Project administrator permission could not be verified/);
  assert.match(queue, /Drafts are\s+for review only and are never sent by this app/);
  assert.match(queue, /Audit history/);
});
