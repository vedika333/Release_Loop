import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  assertCompletionMutationSucceeded,
  getCompletionControlState,
} from '../src/frontend/release-callbacks/completion-attestation-ui.mjs';
import {
  assertCallbackMutationSucceeded,
  filterAndSortCallbackQueueRows,
  formatCallbackActor,
  getCallbackActionAvailability,
  getCallbackEvidenceWarning,
  getCallbackQueueMetrics,
  getCallbackQueueRows,
  getCallbackStatusPresentation,
  getLifecycleConsistencyWarning,
  getRowOutstandingVerification,
  hasUnsavedCallbackDraft,
  isCallbackEvidenceWarning,
} from '../src/frontend/release-callbacks/callback-queue-ui.mjs';
import {
  ISSUE_PANEL_HIERARCHY_FALLBACK_QUERIES,
  ISSUE_PANEL_HIERARCHY_QUERY,
  buildCustomerDraftSuggestion,
  buildJiraIssueAri,
  extractCloudIdFromContext,
  findCurrentIssueRecord,
  getAttestationPresentation,
  getOutstandingVerificationItems,
  getVerdictPresentation,
  isRecoverableTeamworkGraphError,
  normalizeTeamworkGraphHierarchyResponse,
  partitionProjectOverviewIssues,
} from '../src/frontend/release-callbacks/issue-panel-ui.mjs';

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

test('issue panel helpers map verdicts, attestations, Teamwork Graph context, and outstanding verification', () => {
  assert.deepEqual(getVerdictPresentation('Fix Released'), {
    label: 'Released',
    appearance: 'success',
    sectionAppearance: 'success',
  });
  assert.equal(getVerdictPresentation('Partial').appearance, 'moved');
  assert.equal(getVerdictPresentation('Not Released').appearance, 'removed');
  assert.equal(getVerdictPresentation('Unverified').appearance, 'moved');

  assert.equal(getAttestationPresentation('active').appearance, 'success');
  assert.equal(getAttestationPresentation('stale').appearance, 'moved');
  assert.equal(getAttestationPresentation('revoked').appearance, 'removed');

  const cloudId = extractCloudIdFromContext({
    installContext: 'ari:cloud:jira::site/c398f8d3-984e-446e-b479-84467810d395',
  });
  assert.equal(cloudId, 'c398f8d3-984e-446e-b479-84467810d395');
  const customerAri = buildJiraIssueAri(cloudId, '10001');
  assert.equal(customerAri, 'ari:cloud:jira:c398f8d3-984e-446e-b479-84467810d395:issue/10001');
  assert.match(ISSUE_PANEL_HIERARCHY_QUERY, /releaseLoop_getJiraWorkItemHierarchy/);

  const graphOk = normalizeTeamworkGraphHierarchyResponse({
    data: {
      jiraWorkItemHierarchy: {
        edges: [
          { node: { id: customerAri, key: 'RL-1', summary: 'Self', status: 'Open' } },
          {
            node: {
              id: 'ari:cloud:jira:c398f8d3-984e-446e-b479-84467810d395:issue/10002',
              key: 'RL-2',
              summary: 'Linked fix',
              status: 'Done',
            },
          },
        ],
      },
    },
  }, customerAri);
  assert.equal(graphOk.available, true);
  assert.deepEqual(graphOk.linkedWorkItems.map((item) => item.key), ['RL-2']);

  const graphErr = normalizeTeamworkGraphHierarchyResponse({
    errors: [{ message: 'Permission denied' }],
  }, customerAri);
  assert.equal(graphErr.available, false);
  assert.match(graphErr.unavailableReason, /Permission denied/);

  const current = findCurrentIssueRecord({
    customerIssues: [{
      id: '10001',
      key: 'RL-1',
      verdict: 'Fix Released',
      fixes: [{
        key: 'RL-2',
        confirmed: true,
        completionAttestationStatus: 'missing',
        fixVersions: [{ name: '1.0.0', released: false }],
      }],
    }],
  }, 'rl-1');
  assert.equal(current.isCustomerIssue, true);

  const outstanding = getOutstandingVerificationItems({
    issueKey: 'RL-1',
    customerIssue: current.customerIssue,
    workflow: null,
    advisoryContext: graphErr,
  });
  assert.ok(outstanding.some((item) => /completion attestation is missing/i.test(item)));
  assert.ok(outstanding.some((item) => /no Jira Fix Version is marked Released/i.test(item)));
  assert.ok(outstanding.some((item) => /Production deployment/i.test(item)));

  const draft = buildCustomerDraftSuggestion({
    verdict: 'Fix Released',
    customerIssue: { key: 'RL-1', summary: 'Live call issue' },
    releasedVersions: ['1.0.0'],
    confirmedFixes: [],
  });
  assert.match(draft, /does not confirm production deployment/i);
});

test('issue panel hierarchy query selects status { name } and handles OperationNotSupported, RL-2, and overview filtering', () => {
  assert.match(ISSUE_PANEL_HIERARCHY_QUERY, /status\s*\{\s*name\s*\}/);
  assert.equal(ISSUE_PANEL_HIERARCHY_FALLBACK_QUERIES.length, 3);
  assert.equal(
    isRecoverableTeamworkGraphError({
      errors: [{
        message: 'An operation is not implemented: In evaluation not implemented yet',
        extensions: { code: 'OperationNotSupported' },
      }],
    }),
    true
  );

  const rl2Items = getOutstandingVerificationItems({
    issueKey: 'RL-2',
    customerIssue: null,
    projectIssue: { key: 'RL-2', designation: 'engineering-fix' },
  });
  assert.equal(rl2Items.length, 1);
  assert.match(rl2Items[0], /human-confirmed engineering fix/i);

  const partitioned = partitionProjectOverviewIssues({
    customerIssues: [
      { key: 'RL-1', verdict: 'Fix Released', callbackEligibility: { readinessState: 'eligible' } },
      { key: 'RL-9', verdict: 'Fix Released', callbackEligibility: { readinessState: 'unverified' } },
      { key: 'RL-3', verdict: 'Partial', callbackEligibility: { readinessState: 'ineligible' } },
    ],
  });
  assert.deepEqual(partitioned.readyIssues.map((item) => item.key), ['RL-1']);
  assert.deepEqual(partitioned.notReadyIssues.map((item) => item.key), ['RL-9', 'RL-3']);
});

test('project callback queue computes mutually exclusive metrics, filters, search, and sorting dynamically', () => {
  const sampleRows = [
    {
      key: 'SUP-10',
      summary: 'Login outage in EU',
      verdict: 'Fix Released',
      callbackEligibility: { readinessState: 'eligible' },
      workflow: null,
      auditHistory: [],
      fixes: [{ key: 'ENG-1', confirmed: true, completionAttestationStatus: 'active', fixVersions: [{ released: true }] }],
    },
    {
      key: 'SUP-11',
      summary: 'Export timeout on large CSV',
      verdict: 'Fix Released',
      callbackEligibility: { readinessState: 'eligible' },
      workflow: { lifecycleStage: 'Draft prepared', updatedAtMs: 2000 },
      auditHistory: [{ recordedAtMs: 2500 }],
      fixes: [{ key: 'ENG-2', confirmed: true, completionAttestationStatus: 'active', fixVersions: [{ released: true }] }],
    },
    {
      key: 'SUP-12',
      summary: 'Webhook retry delay',
      verdict: 'Fix Released',
      callbackEligibility: { readinessState: 'eligible' },
      workflow: { lifecycleStage: 'Contacted', updatedAtMs: 3000 },
      auditHistory: [{ recordedAtMs: 3500 }],
      fixes: [{ key: 'ENG-3', confirmed: true, completionAttestationStatus: 'active', fixVersions: [{ released: true }] }],
    },
    {
      key: 'SUP-13',
      summary: 'Billing invoice rounding',
      verdict: 'Fix Released',
      callbackEligibility: { readinessState: 'eligible' },
      workflow: { lifecycleStage: 'Customer resolved', updatedAtMs: 4000 },
      auditHistory: [{ recordedAtMs: 4500 }],
      fixes: [{ key: 'ENG-4', confirmed: true, completionAttestationStatus: 'active', fixVersions: [{ released: true }] }],
    },
    {
      key: 'SUP-14',
      summary: 'Audit log missing filter',
      verdict: 'Partial',
      callbackEligibility: { readinessState: 'ineligible' },
      workflow: null,
      auditHistory: [],
      fixes: [{ key: 'ENG-5', confirmed: true, completionAttestationStatus: 'missing', fixVersions: [{ released: false }] }],
    },
  ];

  const metrics = getCallbackQueueMetrics(sampleRows);
  assert.deepEqual(metrics, {
    total: 5,
    readyForFollowUp: 1,
    awaitingApproval: 1,
    awaitingCustomerConfirmation: 1,
    completed: 1,
    needsAttention: 1,
  });

  assert.equal(getCallbackStatusPresentation(sampleRows[0]).label, 'Ready for follow-up');
  assert.equal(getCallbackStatusPresentation(sampleRows[1]).label, 'Awaiting approval');
  assert.equal(getCallbackStatusPresentation(sampleRows[2]).label, 'Awaiting customer response');
  assert.equal(getCallbackStatusPresentation(sampleRows[3]).label, 'Completed');
  assert.equal(getCallbackStatusPresentation(sampleRows[4]).label, 'Evidence incomplete');

  assert.deepEqual(
    filterAndSortCallbackQueueRows(sampleRows, { filter: 'awaiting-approval' }).map((r) => r.key),
    ['SUP-11']
  );
  assert.deepEqual(
    filterAndSortCallbackQueueRows(sampleRows, { filter: 'awaiting-customer' }).map((r) => r.key),
    ['SUP-12']
  );
  assert.deepEqual(
    filterAndSortCallbackQueueRows(sampleRows, { filter: 'completed' }).map((r) => r.key),
    ['SUP-13']
  );
  assert.deepEqual(
    filterAndSortCallbackQueueRows(sampleRows, { filter: 'needs-attention' }).map((r) => r.key),
    ['SUP-14']
  );
  assert.deepEqual(
    filterAndSortCallbackQueueRows(sampleRows, { search: 'csv' }).map((r) => r.key),
    ['SUP-11']
  );
  assert.deepEqual(
    filterAndSortCallbackQueueRows(sampleRows, { sortBy: 'recent' }).map((r) => r.key),
    ['SUP-13', 'SUP-12', 'SUP-11', 'SUP-10', 'SUP-14']
  );
  assert.deepEqual(
    filterAndSortCallbackQueueRows([], { filter: 'all' }),
    []
  );
  assert.equal(formatCallbackActor('557058:1234abcd-5678'), 'Project administrator');
  assert.equal(formatCallbackActor('Vedika Gupta'), 'Vedika Gupta');
  assert.ok(
    getRowOutstandingVerification(sampleRows[4]).some((item) => /completion attestation is missing/i.test(item))
  );
});

test('flags simulated or unconfirmed lifecycle notes without altering audit history and includes terminology guide', () => {
  const simulatedResolvedRow = {
    key: 'SUP-99',
    workflow: { lifecycleStage: 'Customer resolved' },
    auditHistory: [
      {
        eventType: 'CUSTOMER_CONTACT_RECORDED',
        details: { contactNote: 'Simulated demo data, not an actual customer interaction.' },
      },
      {
        eventType: 'CUSTOMER_RESOLVED',
        details: { resolutionNote: 'Await customer confirmation before marking the issue resolved.' },
      },
    ],
  };

  const warning = getLifecycleConsistencyWarning(simulatedResolvedRow);
  assert.match(warning, /simulated or unconfirmed notes/i);
  const status = getCallbackStatusPresentation(simulatedResolvedRow);
  assert.equal(status.appearance, 'moved');
  assert.equal(status.label, 'Customer resolved (unverified note)');

  const queueSource = readFileSync(
    new URL('../src/frontend/release-callbacks/callback-queue.jsx', import.meta.url),
    'utf8'
  );
  assert.match(queueSource, /Understanding Release Loop/);
  assert.match(queueSource, /Done does not mean Released\./);
  assert.match(queueSource, /Released does not mean Production Deployed\./);
  assert.match(queueSource, /Approved does not mean Sent\./);
  assert.match(queueSource, /Draft Prepared does not mean Customer Contacted\./);
  assert.match(queueSource, /Contact Recorded does not mean Customer Confirmed\./);
  assert.match(queueSource, /Customer Resolved requires genuine resolution evidence\./);
  assert.match(queueSource, /Generate draft/);

  const headerIdx = queueSource.indexOf('1. Page Header');
  const metricsIdx = queueSource.indexOf('2. Summary Metrics');
  const toolbarIdx = queueSource.indexOf('3. Search, Filters & Sorting Toolbar');
  const expandedIdx = queueSource.indexOf('5. Expanded Issue Details');
  const guideIdx = queueSource.indexOf('7. Understanding Release Loop Guide');
  assert.ok(headerIdx > 0 && metricsIdx > headerIdx && toolbarIdx > metricsIdx && expandedIdx > toolbarIdx && guideIdx > expandedIdx);
});

test('priority, readiness, and recent activity sorting handle missing values, filters, search, and immutability', () => {
  const dataset = [
    {
      key: 'ACME-30',
      summary: 'Low priority eligible issue',
      priority: 'Low',
      verdict: 'Fix Released',
      callbackEligibility: { readinessState: 'eligible' },
      workflow: { lifecycleStage: 'Ready', updatedAtMs: 1000 },
      auditHistory: [{ recordedAtMs: 1500 }],
    },
    {
      key: 'ACME-10',
      summary: 'Highest priority partial issue',
      priority: 'Highest',
      verdict: 'Partial',
      callbackEligibility: { readinessState: 'ineligible' },
      workflow: null,
      auditHistory: [],
    },
    {
      key: 'ACME-20',
      summary: 'Missing priority unverified issue',
      priority: null,
      verdict: 'Unverified',
      callbackEligibility: { readinessState: 'unverified' },
      workflow: null,
      auditHistory: [{ recordedAtMs: 'not-a-timestamp' }],
    },
    {
      key: 'ACME-40',
      summary: 'Medium priority eligible awaiting approval',
      priority: 'Medium',
      verdict: 'Fix Released',
      callbackEligibility: { readinessState: 'eligible' },
      workflow: { lifecycleStage: 'Draft prepared', updatedAtMs: 5000 },
      auditHistory: [{ recordedAtMs: 6000 }],
    },
  ];
  const snapshot = structuredClone(dataset);

  // Priority sorting places Highest -> Medium -> Low -> Missing regardless of eligibility
  assert.deepEqual(
    filterAndSortCallbackQueueRows(dataset, { sortBy: 'priority' }).map((r) => r.key),
    ['ACME-10', 'ACME-40', 'ACME-30', 'ACME-20']
  );

  // Readiness sorting orders eligible -> ineligible/Partial -> unverified/Unverified
  assert.deepEqual(
    filterAndSortCallbackQueueRows(dataset, { sortBy: 'readiness' }).map((r) => r.key),
    ['ACME-40', 'ACME-30', 'ACME-10', 'ACME-20']
  );

  // Recent activity sorting puts newest timestamp first and missing/invalid timestamps last
  assert.deepEqual(
    filterAndSortCallbackQueueRows(dataset, { sortBy: 'recent' }).map((r) => r.key),
    ['ACME-40', 'ACME-30', 'ACME-10', 'ACME-20']
  );

  // Search + sorting combined
  assert.deepEqual(
    filterAndSortCallbackQueueRows(dataset, { search: 'eligible', sortBy: 'priority' }).map((r) => r.key),
    ['ACME-40', 'ACME-30']
  );

  // Filter + sorting combined
  assert.deepEqual(
    filterAndSortCallbackQueueRows(dataset, { filter: 'needs-attention', sortBy: 'priority' }).map((r) => r.key),
    ['ACME-10', 'ACME-20']
  );

  // Original dataset is never mutated
  assert.deepEqual(dataset, snapshot);
});
