import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';

const mockState = {
  kvs: new Map(),
  sql: new Map(),
  callbacks: new Map(),
  permission: true,
  permissionFailure: false,
  searchFailure: false,
  customerLinks: true,
  linkDirection: 'inward',
  embeddedLinkedStatusName: null,
  linkedStatusName: 'Done',
  additionalProjectIssues: [],
  fixStatusId: 'done',
  fixStatusCategory: 'done',
  fixResolution: null,
  fixVersions: [{ id: '200', name: '1.0.0', released: true }],
  failNextEventWrite: false,
  failNextCallbackAuditWrite: false,
  failNextLegacyWrite: false,
  failNextSqlUpdate: null,
  failNextCallbackSql: null,
  selectBarrier: null,
  callbackSelectBarrier: null,
  permissionCalls: 0,
};

const pairKey = (projectKey, customerIssueId, fixIssueId) =>
  JSON.stringify([projectKey, customerIssueId, fixIssueId]);
const callbackKey = (projectKey, customerIssueId) =>
  JSON.stringify([projectKey, customerIssueId]);

const copy = (value) => structuredClone(value);

const kvs = {
  async get(key) {
    return copy(mockState.kvs.get(key));
  },
  async set(key, value, options) {
    if (
      key.startsWith('release-loop:callback-event:') &&
      mockState.failNextCallbackAuditWrite
    ) {
      mockState.failNextCallbackAuditWrite = false;
      throw new Error('injected callback audit write failure');
    }
    if (key.includes('evidence-event') && mockState.failNextEventWrite) {
      mockState.failNextEventWrite = false;
      mockState.failNextCallbackAuditWrite = false;
      throw new Error('injected KVS event write failure');
    }
    if (
      key.startsWith('release-loop:confirmations:') &&
      mockState.failNextLegacyWrite
    ) {
      mockState.failNextLegacyWrite = false;
      throw new Error('injected KVS confirmation mirror failure');
    }
    if (options?.keyPolicy === 'FAIL_IF_EXISTS' && mockState.kvs.has(key)) {
      throw new Error('key already exists');
    }
    mockState.kvs.set(key, copy(value));
  },
  async delete(key) {
    if (
      key.startsWith('release-loop:confirmations:') &&
      mockState.failNextLegacyWrite
    ) {
      mockState.failNextLegacyWrite = false;
      throw new Error('injected KVS confirmation mirror failure');
    }
    mockState.kvs.delete(key);
  },
  query() {
    let prefix = '';
    return {
      where(_field, condition) {
        prefix = condition.prefix;
        return this;
      },
      limit() {
        return this;
      },
      cursor() {
        return this;
      },
      async getMany() {
        return {
          results: Array.from(mockState.kvs.entries())
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, value]) => ({ key, value: copy(value) })),
        };
      },
    };
  },
};

function stateRowFromInsert(params) {
  return {
    project_key: params[0],
    customer_issue_id: params[1],
    fix_issue_id: params[2],
    schema_version: params[3],
    confirmed: params[4] ? 1 : 0,
    confirmation_epoch_id: params[5],
    completion_epoch_id: params[6],
    completion_approval_event_id: params[7],
    completion_approval_event_key: params[8],
    latest_event_key: params[9],
    state_version: params[10],
    updated_at_ms: params[11],
    legacy_seeded: params[12] ? 1 : 0,
  };
}

async function executeSql(query, params) {
  if (query.includes('INSERT INTO release_loop_callbacks')) {
    if (mockState.failNextCallbackSql === 'insert-before') {
      mockState.failNextCallbackSql = null;
      throw new Error('injected callback SQL insert failure');
    }
    const columns = [
      'project_key',
      'customer_issue_id',
      'lifecycle_stage',
      'readiness_state',
      'readiness_reason',
      'evidence_fingerprint',
      'verdict',
      'draft_revision',
      'priority_rank',
      'priority_reason',
      'created_actor',
      'created_at_ms',
      'updated_actor',
      'updated_at_ms',
      'state_version',
      'latest_audit_event_key',
      'draft_content',
      'approved_draft_revision',
      'approved_evidence_fingerprint',
      'approved_draft_fingerprint',
      'approval_actor',
      'approval_at_ms',
    ];
    const row = Object.fromEntries(columns.map((column, index) => [column, params[index]]));
    const key = callbackKey(row.project_key, row.customer_issue_id);
    if (mockState.callbacks.has(key)) {
      return { rows: { affectedRows: 0 } };
    }
    mockState.callbacks.set(key, row);
    if (mockState.failNextCallbackSql === 'insert-after') {
      mockState.failNextCallbackSql = null;
      throw new Error('injected callback SQL response loss after insert');
    }
    return { rows: { affectedRows: 1 } };
  }

  if (query.trimStart().startsWith('SELECT') &&
      query.includes('FROM release_loop_callbacks')) {
    if (mockState.failNextCallbackSql && typeof mockState.failNextCallbackSql === 'object') {
      const sqlError = mockState.failNextCallbackSql;
      mockState.failNextCallbackSql = null;
      throw sqlError;
    }
    const row = mockState.callbacks.get(callbackKey(params[0], params[1]));
    const barrier = mockState.callbackSelectBarrier;
    if (barrier?.remaining > 0) {
      barrier.remaining -= 1;
      if (barrier.remaining === 0) barrier.release();
      await barrier.promise;
    }
    return { rows: row ? [copy(row)] : [] };
  }

  if (query.trimStart().startsWith('UPDATE release_loop_callbacks')) {
    if (mockState.failNextCallbackSql === 'update-before') {
      mockState.failNextCallbackSql = null;
      throw new Error('injected callback SQL update failure');
    }
    const [
      lifecycle_stage,
      readiness_state,
      readiness_reason,
      evidence_fingerprint,
      verdict,
      draft_revision,
      priority_rank,
      priority_reason,
      updated_actor,
      updated_at_ms,
      state_version,
      latest_audit_event_key,
      draft_content,
      approved_draft_revision,
      approved_evidence_fingerprint,
      approved_draft_fingerprint,
      approval_actor,
      approval_at_ms,
      project_key,
      customer_issue_id,
      expected_state_version,
    ] = params;
    const row = mockState.callbacks.get(callbackKey(project_key, customer_issue_id));
    if (!row || row.state_version !== expected_state_version) {
      return { rows: { affectedRows: 0 } };
    }
    Object.assign(row, {
      lifecycle_stage,
      readiness_state,
      readiness_reason,
      evidence_fingerprint,
      verdict,
      draft_revision,
      priority_rank,
      priority_reason,
      updated_actor,
      updated_at_ms,
      state_version,
      latest_audit_event_key,
      draft_content,
      approved_draft_revision,
      approved_evidence_fingerprint,
      approved_draft_fingerprint,
      approval_actor,
      approval_at_ms,
    });
    if (mockState.failNextCallbackSql === 'update-after') {
      mockState.failNextCallbackSql = null;
      throw new Error('injected callback SQL response loss after update');
    }
    return { rows: { affectedRows: 1 } };
  }

  if (query.includes('INSERT INTO release_loop_evidence_state')) {
    const row = stateRowFromInsert(params);
    const key = pairKey(row.project_key, row.customer_issue_id, row.fix_issue_id);
    if (!mockState.sql.has(key)) mockState.sql.set(key, row);
    return { rows: { affectedRows: mockState.sql.has(key) ? 1 : 0 } };
  }

  if (query.trimStart().startsWith('SELECT')) {
    if (query.includes('fix_issue_id = ?')) {
      const key = pairKey(params[0], params[1], params[2]);
      const row = mockState.sql.get(key);
      const resultRows = row ? [copy(row)] : [];
      const barrier = mockState.selectBarrier;
      if (barrier?.remaining > 0) {
        barrier.remaining -= 1;
        if (barrier.remaining === 0) barrier.release();
        await barrier.promise;
      }
      return { rows: resultRows };
    }
    if (query.includes('customer_issue_id IN')) {
      const [projectKey, ...customerIssueIds] = params;
      return {
        rows: Array.from(mockState.sql.values())
          .filter((row) =>
            row.project_key === projectKey &&
            customerIssueIds.includes(row.customer_issue_id)
          )
          .map(copy),
      };
    }
  }

  if (query.trimStart().startsWith('UPDATE release_loop_evidence_state')) {
    const [
      confirmed,
      confirmationEpochId,
      completionEpochId,
      completionApprovalEventId,
      completionApprovalEventKey,
      latestEventKey,
      updatedAtMs,
      legacySeeded,
      projectKey,
      customerIssueId,
      fixIssueId,
      expectedVersion,
    ] = params;
    const key = pairKey(projectKey, customerIssueId, fixIssueId);
    const row = mockState.sql.get(key);
    if (mockState.failNextSqlUpdate === 'before') {
      mockState.failNextSqlUpdate = null;
      throw new Error('injected SQL error before update');
    }
    if (mockState.failNextSqlUpdate === 'conflict') {
      mockState.failNextSqlUpdate = null;
      row.state_version += 1;
      return { rows: { affectedRows: 0 } };
    }
    if (!row || row.state_version !== expectedVersion) {
      return { rows: { affectedRows: 0 } };
    }
    Object.assign(row, {
      confirmed: confirmed ? 1 : 0,
      confirmation_epoch_id: confirmationEpochId,
      completion_epoch_id: completionEpochId,
      completion_approval_event_id: completionApprovalEventId,
      completion_approval_event_key: completionApprovalEventKey,
      latest_event_key: latestEventKey,
      state_version: row.state_version + 1,
      updated_at_ms: updatedAtMs,
      legacy_seeded: legacySeeded ? 1 : 0,
    });
    if (mockState.failNextSqlUpdate === 'after') {
      mockState.failNextSqlUpdate = null;
      throw new Error('injected SQL response loss after commit');
    }
    return { rows: { affectedRows: 1 } };
  }

  throw new Error(`Unexpected SQL in test: ${query}`);
}

const sql = {
  prepare(query) {
    let params = [];
    return {
      bindParams(...values) {
        params = values;
        return this;
      },
      execute() {
        return executeSql(query, params);
      },
    };
  },
};

const route = (strings, ...values) =>
  strings.reduce((result, part, index) =>
    result + part + (values[index] === undefined ? '' : values[index]), '');

function response(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Injected failure',
    async json() {
      return copy(data);
    },
    async text() {
      return typeof data === 'string' ? data : JSON.stringify(data);
    },
  };
}

const linkedIssueReference = () => ({
  key: 'RL-2',
  ...(mockState.embeddedLinkedStatusName
    ? { fields: { status: { name: mockState.embeddedLinkedStatusName } } }
    : {}),
});

const customerIssueLink = () => ({
  id: 'link-1',
  type: { id: 'link-type-1', name: 'relates to' },
  [mockState.linkDirection === 'outward' ? 'outwardIssue' : 'inwardIssue']:
    linkedIssueReference(),
});

const customerIssue = () => ({
  id: '10001',
  key: 'RL-1',
  fields: {
    project: { key: 'RL' },
    summary: 'Customer issue',
    created: '2026-01-01T00:00:00.000Z',
    priority: { id: '3', name: 'Medium' },
    status: { name: 'Open' },
    issuetype: { id: '100', name: 'Customer Bug' },
    issuelinks: mockState.customerLinks
      ? [customerIssueLink()]
      : [],
  },
});

const fixIssue = () => ({
  id: '10002',
  key: 'RL-2',
  fields: {
    project: { key: 'RL' },
    summary: 'Engineering fix',
    status: {
      ...(mockState.linkedStatusName ? { name: mockState.linkedStatusName } : {}),
      id: mockState.fixStatusId,
      statusCategory: { key: mockState.fixStatusCategory },
    },
    resolution: mockState.fixResolution,
    fixVersions: copy(mockState.fixVersions),
  },
});

const api = {
  asUser() {
    return {
      async requestJira(jiraRoute) {
        const path = String(jiraRoute);
        if (path.includes('/mypermissions?')) {
          mockState.permissionCalls += 1;
          if (mockState.permissionFailure) return response('permission endpoint failed', 503);
          return response({
            permissions: {
              ADMINISTER_PROJECTS: { havePermission: mockState.permission },
            },
          });
        }
        if (path.startsWith('/rest/api/3/search/jql')) {
          if (mockState.searchFailure) {
            return response('issue search unavailable', 503);
          }
          return response({
            issues: [{
              ...customerIssue(),
              fields: {
                ...customerIssue().fields,
                project: { key: 'RL' },
              },
            }, ...copy(mockState.additionalProjectIssues)],
            isLast: true,
          });
        }
        if (path.startsWith('/rest/api/3/project/RL/versions')) {
          return response([{ id: '200', name: '1.0.0', released: true }]);
        }
        if (path.includes('/issue/RL-1?')) return response(customerIssue());
        if (path.includes('/issue/RL-2?')) return response(fixIssue());
        return response('not found', 404);
      },
    };
  },
};

class ResolverMock {
  constructor() {
    this.functions = {};
  }
  define(name, callback) {
    this.functions[name] = callback;
    return this;
  }
  getDefinitions() {
    const functions = this.functions;
    return async (request, runtime) => {
      const callback = functions[request.call.functionKey];
      return callback({
        payload: request.call.payload || {},
        context: {
          ...request.context,
          accountId: runtime?.principal?.accountId,
        },
      });
    };
  }
}

mock.module('@forge/api', {
  exports: { default: api, route },
});
mock.module('@forge/kvs', {
  exports: {
    kvs,
    WhereConditions: {
      beginsWith: (prefix) => ({ prefix }),
    },
  },
});
mock.module('@forge/resolver', { exports: { default: ResolverMock } });
mock.module('@forge/sql', { exports: { sql } });

const {
  handler,
  createEvidenceEvent,
  evidenceEventKey,
  evidenceStateKey,
  getCallbackDataForProject,
  readCallbackAuditHistory,
  readCommittedEvidenceEventHistory,
} = await import('../src/release-callbacks.js');

const invoke = (functionKey, payload, accountId = 'admin-1') =>
  handler(
    {
      call: { functionKey, payload },
      context: {
        extension: { project: { key: 'RL' } },
        accountId: 'frontend-spoofed-account',
      },
    },
    accountId ? { principal: { accountId } } : {}
  );

const basePayload = {
  customerIssueKey: 'RL-1',
  fixIssueKey: 'RL-2',
};

test('callbacks handler retains the legacy issue evidence resolver', async () => {
  mockState.linkDirection = 'inward';
  const result = await invoke('getIssueEvidence', { issueKey: 'rl-1' });

  assert.equal(result.issueKey, 'RL-1');
  assert.equal(result.summary, 'Customer issue');
  assert.deepEqual(result.linkedIssues.map((issue) => issue.key), ['RL-2']);
  assert.equal(result.linkedIssues[0].summary, 'Engineering fix');
  assert.equal(result.linkedIssues[0].status, 'Done');
  assert.equal(result.linkedIssues[0].statusSource, 'issue details');
});

test('linked issue status is retrieved for inward and outward links', async () => {
  for (const linkDirection of ['inward', 'outward']) {
    mockState.linkDirection = linkDirection;
    const result = await invoke('getIssueEvidence', { issueKey: 'RL-1' });
    assert.equal(result.linkedIssues[0].status, 'Done');
    assert.equal(result.linkedIssues[0].statusSource, 'issue details');
  }
});

test('linked issue status falls back to actual link data and otherwise explains unavailability', async () => {
  mockState.linkedStatusName = null;
  mockState.embeddedLinkedStatusName = 'In Progress';
  const fallback = await invoke('getIssueEvidence', { issueKey: 'RL-1' });
  assert.equal(fallback.linkedIssues[0].status, 'In Progress');
  assert.equal(fallback.linkedIssues[0].statusSource, 'issue link');

  mockState.embeddedLinkedStatusName = null;
  const unavailable = await invoke('getIssueEvidence', { issueKey: 'RL-1' });
  assert.equal(unavailable.linkedIssues[0].status, 'Unavailable');
  assert.match(unavailable.linkedIssues[0].statusUnavailableReason, /without fields\.status\.name/);
});

test('getCallbackData accepts the issue panel current issue key', async () => {
  mockState.kvs.set('release-loop:customer-issue-types:RL', ['100']);
  mockState.kvs.set('release-loop:customer-reported-issue-ids:RL', ['10001']);
  const result = await invoke('getCallbackData', { issueKey: 'RL-1' });

  assert.deepEqual(result.customerIssues.map((issue) => issue.key), ['RL-1']);
});

test('legacy issue-type settings remain readable but do not designate customer issues', async () => {
  mockState.kvs.set('release-loop:customer-issue-types:RL', ['100']);
  const result = await invoke('getCallbackData', {});

  assert.deepEqual(result.customerIssues, []);
  assert.deepEqual(result.legacyIssueTypes, [{ id: '100', name: 'Customer Bug' }]);
  assert.equal(result.classificationRequired, true);
});

test('legacy issue-type settings cannot authorize fix confirmation without per-issue designation', async () => {
  mockState.kvs.set('release-loop:customer-issue-types:RL', ['100']);
  const result = await invoke('setFixConfirmation', {
    ...basePayload,
    confirmed: true,
  });

  assert.match(result.error, /not classified as a customer-reported issue/);
  assert.equal(mockState.sql.size, 0);
  assert.equal(mockState.kvs.has('release-loop:confirmations:RL:RL-1'), false);
});

test('project linked issue status uses detail response then link payload, and reports missing status', async () => {
  mockState.kvs.set('release-loop:customer-reported-issue-ids:RL', ['10001']);
  mockState.linkedStatusName = null;
  mockState.embeddedLinkedStatusName = 'In Progress';
  const fallback = await invoke('getCallbackData', {});
  assert.equal(fallback.customerIssues[0].fixes[0].status, 'In Progress');
  assert.equal(fallback.customerIssues[0].fixes[0].statusSource, 'issue link');

  mockState.embeddedLinkedStatusName = null;
  const unavailable = await invoke('getCallbackData', {});
  assert.equal(unavailable.customerIssues[0].fixes[0].status, 'Unavailable');
  assert.match(unavailable.customerIssues[0].fixes[0].statusUnavailableReason, /without fields\.status\.name/);
});

test('only project administrators can designate customer-reported issues', async () => {
  mockState.permission = false;
  const result = await invoke('setCustomerIssueDesignation', {
    issueKey: 'RL-1',
    isCustomerReported: true,
  }, 'regular-user');

  assert.match(result.error, /Project administrator permission is required/);
  assert.equal(mockState.kvs.has('release-loop:customer-reported-issue-ids:RL'), false);
});

test('customer designation is per issue even when all issues share the same Jira type', async () => {
  mockState.additionalProjectIssues = [
    {
      id: '10002',
      key: 'RL-2',
      fields: {
        project: { key: 'RL' },
        summary: 'Engineering fix',
        issuetype: { id: '100', name: 'Customer Bug' },
        issuelinks: [{ inwardIssue: { key: 'RL-1' } }],
      },
    },
    {
      id: '10003',
      key: 'RL-3',
      fields: {
        project: { key: 'RL' },
        summary: 'Another customer report',
        issuetype: { id: '100', name: 'Customer Bug' },
        issuelinks: [],
      },
    },
  ];
  seedSqlConfirmedState();
  assert.equal((await invoke('setCustomerIssueDesignation', {
    issueKey: 'RL-1',
    isCustomerReported: true,
  })).ok, true);
  assert.equal((await invoke('setCustomerIssueDesignation', {
    issueKey: 'RL-3',
    isCustomerReported: true,
  })).ok, true);

  const result = await invoke('getCallbackData', {});
  assert.deepEqual(
    result.customerIssues.map((issue) => issue.key),
    ['RL-1', 'RL-3']
  );
  assert.deepEqual(
    result.projectIssues.map((issue) => [issue.key, issue.designation]),
    [
      ['RL-1', 'customer-reported'],
      ['RL-2', 'engineering-fix'],
      ['RL-3', 'customer-reported'],
    ]
  );
});

test('designation rejects a reverse-linked reciprocal primary entry', async () => {
  mockState.additionalProjectIssues = [{
    id: '10002',
    key: 'RL-2',
    fields: {
      project: { key: 'RL' },
      summary: 'Engineering fix',
      issuetype: { id: '100', name: 'Customer Bug' },
      issuelinks: [{ inwardIssue: { key: 'RL-1' } }],
    },
  }];
  mockState.kvs.set('release-loop:customer-reported-issue-ids:RL', ['10001']);

  const result = await invoke('setCustomerIssueDesignation', {
    issueKey: 'RL-2',
    isCustomerReported: true,
  });

  assert.match(result.error, /linked to already designated customer issue RL-1/);
  assert.deepEqual(
    mockState.kvs.get('release-loop:customer-reported-issue-ids:RL'),
    ['10001']
  );
});

test('removing designation preserves SQL evidence and append-only KVS audit history', async () => {
  seedActiveSqlAttestation();
  const historyBefore = await readCommittedEvidenceEventHistory('RL', '10001', '10002');
  const result = await invoke('setCustomerIssueDesignation', {
    issueKey: 'RL-1',
    isCustomerReported: false,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(
    mockState.kvs.get('release-loop:customer-reported-issue-ids:RL'),
    []
  );
  assert.equal(mockState.sql.size, 1);
  assert.deepEqual(
    await readCommittedEvidenceEventHistory('RL', '10001', '10002'),
    historyBefore
  );
  const refreshed = await invoke('getCallbackData', {});
  assert.deepEqual(refreshed.customerIssues, []);
});

const seedLegacyConfirmation = () => {
  mockState.kvs.set('release-loop:customer-issue-types:RL', ['100']);
  mockState.kvs.set('release-loop:customer-reported-issue-ids:RL', ['10001']);
  mockState.kvs.set('release-loop:confirmations:RL:RL-1', ['RL-2']);
};

const seedSqlConfirmedState = ({
  completionApprovalEventId = null,
  completionApprovalEventKey = null,
  latestEventKey = null,
  version = 0,
} = {}) => {
  mockState.sql.set(pairKey('RL', '10001', '10002'), {
    project_key: 'RL',
    customer_issue_id: '10001',
    fix_issue_id: '10002',
    schema_version: 1,
    confirmed: 1,
    confirmation_epoch_id: '11111111-1111-4111-8111-111111111111',
    completion_epoch_id: '22222222-2222-4222-8222-222222222222',
    completion_approval_event_id: completionApprovalEventId,
    completion_approval_event_key: completionApprovalEventKey,
    latest_event_key: latestEventKey,
    state_version: version,
    updated_at_ms: Date.now(),
    legacy_seeded: 0,
  });
  mockState.kvs.set('release-loop:customer-issue-types:RL', ['100']);
  mockState.kvs.set('release-loop:customer-reported-issue-ids:RL', ['10001']);
  mockState.kvs.set('release-loop:confirmations:RL:RL-1', ['RL-2']);
};

function addEvidenceEvent(event) {
  const key = evidenceEventKey(
    event.projectKey,
    event.customerIssueId,
    event.fixIssueId,
    event.recordedAtMs,
    event.eventId
  );
  mockState.kvs.set(key, event);
  return key;
}

function seedActiveSqlAttestation() {
  seedSqlConfirmedState();
  const state = mockState.sql.get(pairKey('RL', '10001', '10002'));
  const event = createEvidenceEvent({
    eventType: 'COMPLETION_APPROVED',
    projectKey: 'RL',
    customerIssueId: '10001',
    customerIssueKey: 'RL-1',
    fixIssueId: '10002',
    fixIssueKey: 'RL-2',
    actorAccountId: 'admin-1',
    confirmationEpochId: state.confirmation_epoch_id,
    completionEpochId: state.completion_epoch_id,
    evidenceReference: 'https://example.test/change/123',
    evidenceExplanation: 'QA verified the fix in the staging environment.',
    jiraSnapshot: {
      statusId: 'done',
      statusCategoryKey: 'done',
      resolutionId: null,
      fixVersionIds: ['200'],
      matchingIssueLinks: [{ id: 'link-1', typeId: 'link-type-1' }],
      fixChangelogWatermark: null,
      customerChangelogWatermark: null,
    },
  });
  const eventKey = addEvidenceEvent(event);
  state.completion_approval_event_id = event.eventId;
  state.completion_approval_event_key = eventKey;
  state.latest_event_key = eventKey;
}

function seedRevokedSqlAttestation() {
  seedSqlConfirmedState();
  const state = mockState.sql.get(pairKey('RL', '10001', '10002'));
  const approvalEvent = createEvidenceEvent({
    eventType: 'COMPLETION_APPROVED',
    projectKey: 'RL',
    customerIssueId: '10001',
    customerIssueKey: 'RL-1',
    fixIssueId: '10002',
    fixIssueKey: 'RL-2',
    actorAccountId: 'admin-1',
    confirmationEpochId: state.confirmation_epoch_id,
    completionEpochId: state.completion_epoch_id,
    evidenceReference: 'https://example.test/change/123',
    evidenceExplanation: 'QA verified the fix in the staging environment.',
    jiraSnapshot: {
      statusId: 'done',
      statusCategoryKey: 'done',
      resolutionId: null,
      fixVersionIds: ['200'],
      matchingIssueLinks: [{ id: 'link-1', typeId: 'link-type-1' }],
      fixChangelogWatermark: null,
      customerChangelogWatermark: null,
    },
  });
  const approvalEventKey = addEvidenceEvent(approvalEvent);
  state.completion_epoch_id = '33333333-3333-4333-8333-333333333333';
  const event = createEvidenceEvent({
    eventType: 'COMPLETION_REVOKED',
    projectKey: 'RL',
    customerIssueId: '10001',
    customerIssueKey: 'RL-1',
    fixIssueId: '10002',
    fixIssueKey: 'RL-2',
    actorAccountId: 'admin-1',
    confirmationEpochId: state.confirmation_epoch_id,
    completionEpochId: state.completion_epoch_id,
    previousEventKey: approvalEventKey,
    revokesApprovalEventId: approvalEvent.eventId,
    reason: 'Approval withdrawn.',
  });
  state.latest_event_key = addEvidenceEvent(event);
}

function seedLegacyKvsAttestation() {
  seedActiveSqlAttestation();
  const state = mockState.sql.get(pairKey('RL', '10001', '10002'));
  const event = mockState.kvs.get(state.completion_approval_event_key);
  mockState.sql.clear();
  mockState.kvs.set(
    evidenceStateKey('RL', '10001', '10002'),
    {
      schemaVersion: 1,
      projectKey: 'RL',
      customerIssueId: '10001',
      fixIssueId: '10002',
      confirmed: true,
      confirmationEpochId: state.confirmation_epoch_id,
      completionEpochId: state.completion_epoch_id,
      completionApprovalEventId: event.eventId,
      updatedAtMs: Date.now(),
    }
  );
}

const approvalPayload = {
  ...basePayload,
  evidenceReference: 'https://example.test/change/123',
};

afterEach(() => {
  mockState.kvs.clear();
  mockState.sql.clear();
  mockState.callbacks.clear();
  mockState.permission = true;
  mockState.permissionFailure = false;
  mockState.searchFailure = false;
  mockState.customerLinks = true;
  mockState.linkDirection = 'inward';
  mockState.embeddedLinkedStatusName = null;
  mockState.linkedStatusName = 'Done';
  mockState.additionalProjectIssues = [];
  mockState.fixStatusId = 'done';
  mockState.fixStatusCategory = 'done';
  mockState.fixResolution = null;
  mockState.fixVersions = [{ id: '200', name: '1.0.0', released: true }];
  mockState.failNextEventWrite = false;
  mockState.failNextLegacyWrite = false;
  mockState.failNextSqlUpdate = null;
  mockState.failNextCallbackSql = null;
  mockState.selectBarrier = null;
  mockState.callbackSelectBarrier = null;
  mockState.permissionCalls = 0;
});

test('completion approval rejects missing actor identity and frontend-supplied identity', async () => {
  const result = await invoke('setCompletionAttestation', approvalPayload, null);
  assert.match(result.error, /acting user account ID/);
  assert.equal(mockState.permissionCalls, 0);
});

test('completion approval fails closed for unauthorized users and permission API failures', async () => {
  seedLegacyConfirmation();
  mockState.permission = false;
  const denied = await invoke('setCompletionAttestation', approvalPayload);
  assert.match(denied.error, /Project administrator permission is required/);

  mockState.permissionFailure = true;
  const unavailable = await invoke('setCompletionAttestation', approvalPayload);
  assert.match(unavailable.error, /HTTP 503/);
  assert.equal(mockState.sql.size, 0);
});

test('completion approval rejects invalid issue links and missing evidence', async () => {
  seedLegacyConfirmation();
  const missingEvidence = await invoke('setCompletionAttestation', basePayload);
  assert.match(missingEvidence.error, /evidence reference or an explanation/);

  mockState.customerLinks = false;
  const invalidLink = await invoke('setCompletionAttestation', approvalPayload);
  assert.match(invalidLink.error, /not currently linked/);
  assert.equal(mockState.sql.size, 0);
});

test('completion approval and revocation commit an auditable event chain without requiring Resolution', async () => {
  seedLegacyConfirmation();
  const approved = await invoke('setCompletionAttestation', approvalPayload);
  assert.deepEqual(approved, { ok: true });

  const state = mockState.sql.get(pairKey('RL', '10001', '10002'));
  assert.equal(state.confirmed, 1);
  assert.ok(state.completion_approval_event_id);
  assert.ok(state.completion_approval_event_key);

  const missingReason = await invoke('revokeCompletionAttestation', basePayload);
  assert.match(missingReason.error, /reason before revoking/);

  const revoked = await invoke('revokeCompletionAttestation', {
    ...basePayload,
    reason: 'Release evidence was withdrawn.',
  });
  assert.deepEqual(revoked, { ok: true });
  assert.equal(state.completion_approval_event_id, null);
  assert.equal(state.completion_approval_event_key, null);

  const history = await readCommittedEvidenceEventHistory('RL', '10001', '10002');
  assert.deepEqual(history.map((event) => event.eventType), [
    'COMPLETION_APPROVED',
    'COMPLETION_REVOKED',
  ]);
  assert.equal(history[0].actorAccountId, 'admin-1');
  assert.ok(history[0].recordedAt);
});

test('revocation fails closed for users without project-admin permission', async () => {
  seedLegacyConfirmation();
  assert.deepEqual(await invoke('setCompletionAttestation', approvalPayload), { ok: true });
  mockState.permission = false;

  const result = await invoke('revokeCompletionAttestation', {
    ...basePayload,
    reason: 'Approval no longer applies.',
  }, 'regular-user');
  assert.match(result.error, /Project administrator permission is required/);
  assert.ok(mockState.sql.get(pairKey('RL', '10001', '10002')).completion_approval_event_id);
});

test('repeated approval and revocation requests are idempotent', async () => {
  seedLegacyConfirmation();
  assert.deepEqual(await invoke('setCompletionAttestation', approvalPayload), { ok: true });
  assert.deepEqual(await invoke('setCompletionAttestation', approvalPayload), { ok: true });
  assert.equal((await readCommittedEvidenceEventHistory('RL', '10001', '10002')).length, 1);

  const revokePayload = { ...basePayload, reason: 'Approval no longer applies.' };
  assert.deepEqual(await invoke('revokeCompletionAttestation', revokePayload), { ok: true });
  assert.deepEqual(await invoke('revokeCompletionAttestation', revokePayload), { ok: true });
  assert.equal((await readCommittedEvidenceEventHistory('RL', '10001', '10002')).length, 2);
});

test('KVS event failures do not activate approval, and retries can complete', async () => {
  seedLegacyConfirmation();
  mockState.failNextEventWrite = true;
  const failed = await invoke('setCompletionAttestation', approvalPayload);
  assert.match(failed.error, /KVS event write failure/);
  assert.equal(
    mockState.sql.get(pairKey('RL', '10001', '10002')).completion_approval_event_id,
    null
  );

  assert.deepEqual(await invoke('setCompletionAttestation', approvalPayload), { ok: true });
});

test('orphaned events from interrupted SQL writes remain inactive and retries succeed', async () => {
  seedLegacyConfirmation();
  mockState.failNextSqlUpdate = 'before';
  const interrupted = await invoke('setCompletionAttestation', approvalPayload);
  assert.match(interrupted.error, /SQL error before update/);
  assert.equal(
    mockState.sql.get(pairKey('RL', '10001', '10002')).completion_approval_event_id,
    null
  );

  assert.deepEqual(await invoke('setCompletionAttestation', approvalPayload), { ok: true });
  assert.equal((await readCommittedEvidenceEventHistory('RL', '10001', '10002')).length, 1);
});

test('a lost SQL response after commit is recognized through the committed event chain', async () => {
  seedLegacyConfirmation();
  mockState.failNextSqlUpdate = 'after';
  assert.deepEqual(await invoke('setCompletionAttestation', approvalPayload), { ok: true });
  assert.equal((await readCommittedEvidenceEventHistory('RL', '10001', '10002')).length, 1);
});

test('fix unconfirmation remains available without admin permission when no completion is active', async () => {
  seedLegacyConfirmation();
  mockState.permission = false;
  const result = await invoke('setFixConfirmation', {
    ...basePayload,
    confirmed: false,
  }, 'regular-user');

  assert.deepEqual(result, { ok: true });
  assert.equal(mockState.permissionCalls, 0);
  assert.equal(
    mockState.sql.get(pairKey('RL', '10001', '10002')).confirmed,
    0
  );
});

test('fix confirmation requires a currently valid Jira link', async () => {
  mockState.kvs.set('release-loop:customer-reported-issue-ids:RL', ['10001']);
  mockState.customerLinks = false;

  const result = await invoke('setFixConfirmation', {
    ...basePayload,
    confirmed: true,
  });
  assert.match(result.error, /not currently linked/);
  assert.equal(mockState.sql.size, 0);
});

test('fix unconfirmation requires project-admin permission when completion is active', async () => {
  seedLegacyConfirmation();
  assert.deepEqual(await invoke('setCompletionAttestation', approvalPayload), { ok: true });
  mockState.permission = false;

  const result = await invoke('setFixConfirmation', {
    ...basePayload,
    confirmed: false,
  }, 'regular-user');
  assert.match(result.error, /Project administrator permission is required/);
  assert.equal(
    mockState.sql.get(pairKey('RL', '10001', '10002')).confirmed,
    1
  );
  assert.ok(mockState.sql.get(pairKey('RL', '10001', '10002')).completion_approval_event_id);
});

test('failed legacy confirmation mirror is reported and repaired on retry', async () => {
  seedLegacyConfirmation();
  mockState.failNextLegacyWrite = true;
  const failed = await invoke('setFixConfirmation', {
    ...basePayload,
    confirmed: false,
  }, 'regular-user');
  assert.match(failed.error, /confirmation mirror failure/);
  assert.equal(mockState.sql.get(pairKey('RL', '10001', '10002')).confirmed, 0);

  assert.deepEqual(await invoke('setFixConfirmation', {
    ...basePayload,
    confirmed: false,
  }, 'regular-user'), { ok: true });
});

test('concurrent approval and unconfirmation cannot leave an approval active for an unconfirmed fix', async () => {
  seedSqlConfirmedState();
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  mockState.selectBarrier = { remaining: 2, promise, release };

  const [approval, unconfirmation] = await Promise.all([
    invoke('setCompletionAttestation', approvalPayload),
    invoke('setFixConfirmation', {
      ...basePayload,
      confirmed: false,
    }),
  ]);

  const state = mockState.sql.get(pairKey('RL', '10001', '10002'));
  assert.equal(state.confirmed, 0);
  assert.equal(state.completion_approval_event_id, null);
  assert.deepEqual(unconfirmation, { ok: true });
  assert.ok(approval.ok === true || typeof approval.error === 'string');

  const committedEvents = await readCommittedEvidenceEventHistory('RL', '10001', '10002');
  assert.equal(committedEvents.at(-1).eventType, 'FIX_UNCONFIRMED');
});

test('CAS conflicts retry from the latest SQL state instead of overwriting it', async () => {
  seedSqlConfirmedState();
  mockState.failNextSqlUpdate = 'conflict';

  const result = await invoke('setCompletionAttestation', approvalPayload);
  assert.deepEqual(result, { ok: true });
  const committedEvents = await readCommittedEvidenceEventHistory('RL', '10001', '10002');
  assert.equal(committedEvents.length, 1);
  assert.equal(
    mockState.sql.get(pairKey('RL', '10001', '10002')).completion_approval_event_id,
    committedEvents[0].eventId
  );
});

test('getCallbackData only counts a current active SQL attestation and permits null Resolution', async () => {
  seedActiveSqlAttestation();
  const result = await invoke('getCallbackData', {});

  assert.equal(result.customerIssues[0].verdict, 'Fix Released');
  assert.equal(result.customerIssues[0].callbackEligibility.readinessState, 'eligible');
  assert.match(
    result.customerIssues[0].callbackEvidenceFingerprint,
    /^[0-9a-f]{64}$/
  );
  assert.equal(result.callbackQueue[0].key, 'RL-1');
  assert.equal(result.callbackQueue[0].priorityRank, 1);
  assert.match(result.customerIssues[0].reason, /active Release Loop completion attestation/);
  assert.doesNotMatch(result.customerIssues[0].reason, /successful resolution/i);
  assert.match(result.customerIssues[0].reason, /does not assert that Jira Resolution is set/);
  assert.equal(result.customerIssues[0].fixes[0].completionAttestationStatus, 'active');
  assert.match(result.customerIssues[0].fixes[0].completionApprovalEventId, /^[0-9a-f-]{36}$/i);
  assert.equal(result.customerIssues[0].fixes[0].resolution, null);
  assert.equal(
    result.customerIssues[0].fixes[0].completionEvidenceReference,
    'https://example.test/change/123'
  );
  assert.equal(
    result.customerIssues[0].fixes[0].completionEvidenceExplanation,
    'QA verified the fix in the staging environment.'
  );
  assert.equal(result.customerIssues[0].fixes[0].completionApprovedBy, 'admin-1');
  assert.ok(result.customerIssues[0].fixes[0].completionApprovedAt);
  assert.deepEqual(result.completionAttestationPermission, {
    canManage: true,
    status: 'allowed',
  });
});

test('Jira search API failures return an error and never a callback-ready queue', async () => {
  seedActiveSqlAttestation();
  mockState.searchFailure = true;

  const result = await invoke('getCallbackData', {});

  assert.match(result.error, /HTTP 503/);
  assert.equal(result.callbackQueue, undefined);
});

test('project evidence loader filters to one customer issue and can skip UI-only permission lookup', async () => {
  seedActiveSqlAttestation();
  mockState.permission = false;
  const result = await getCallbackDataForProject('RL', {
    issueKey: 'rl-1',
    includePermissionCheck: false,
  });

  assert.equal(result.customerIssues.length, 1);
  assert.equal(result.customerIssues[0].key, 'RL-1');
  assert.equal(result.customerIssues[0].verdict, 'Fix Released');
  assert.equal(result.customerIssues[0].fixes[0].completionAttestationStatus, 'active');
  assert.equal(result.completionAttestationPermission, null);
  assert.equal(mockState.permissionCalls, 0);
});

test('getCallbackData reports denied or unverifiable admin permission without hiding evidence', async () => {
  seedActiveSqlAttestation();
  mockState.permission = false;
  const denied = await invoke('getCallbackData', {});
  assert.deepEqual(denied.completionAttestationPermission, {
    canManage: false,
    status: 'denied',
  });
  assert.equal(denied.customerIssues[0].fixes[0].completionAttestationStatus, 'active');

  mockState.permissionFailure = true;
  const unavailable = await invoke('getCallbackData', {});
  assert.equal(unavailable.completionAttestationPermission.canManage, false);
  assert.equal(unavailable.completionAttestationPermission.status, 'unavailable');
  assert.equal(unavailable.customerIssues[0].fixes[0].completionAttestationStatus, 'active');
});

test('getCallbackData migrates legacy KVS attestations without losing their approval event', async () => {
  seedLegacyKvsAttestation();
  const result = await invoke('getCallbackData', {});

  assert.equal(result.customerIssues[0].verdict, 'Fix Released');
  assert.equal(result.customerIssues[0].fixes[0].completionAttestationStatus, 'active');
  assert.equal(mockState.sql.size, 1);
});

test('getCallbackData marks missing and revoked attestations as not released evidence', async () => {
  seedSqlConfirmedState();
  const missing = await invoke('getCallbackData', {});
  assert.equal(missing.customerIssues[0].verdict, 'Unverified');
  assert.equal(missing.customerIssues[0].fixes[0].completionAttestationStatus, 'missing');

  mockState.sql.clear();
  mockState.kvs.clear();
  seedRevokedSqlAttestation();
  const revoked = await invoke('getCallbackData', {});
  assert.equal(revoked.customerIssues[0].verdict, 'Not Released');
  assert.equal(revoked.customerIssues[0].fixes[0].completionAttestationStatus, 'revoked');
  assert.equal(
    revoked.customerIssues[0].fixes[0].completionRevocationReason,
    'Approval withdrawn.'
  );
  assert.equal(revoked.customerIssues[0].fixes[0].completionRevokedBy, 'admin-1');
  assert.equal(
    revoked.customerIssues[0].fixes[0].completionEvidenceReference,
    'https://example.test/change/123'
  );
});

test('getCallbackData requires re-attestation after Jira status or Fix Version changes', async () => {
  seedActiveSqlAttestation();
  mockState.fixStatusId = 'inprogress';
  mockState.fixStatusCategory = 'indeterminate';
  const changedStatus = await invoke('getCallbackData', {});
  assert.equal(changedStatus.customerIssues[0].verdict, 'Unverified');
  assert.equal(
    changedStatus.customerIssues[0].callbackEligibility.readinessState,
    'unverified'
  );
  assert.equal(changedStatus.customerIssues[0].fixes[0].completionAttestationStatus, 'stale');

  mockState.sql.clear();
  mockState.kvs.clear();
  mockState.fixStatusId = 'done';
  mockState.fixStatusCategory = 'done';
  seedActiveSqlAttestation();
  mockState.fixVersions = [{ id: '201', name: '2.0.0', released: true }];
  const changedVersion = await invoke('getCallbackData', {});
  assert.equal(changedVersion.customerIssues[0].verdict, 'Unverified');
  assert.equal(
    changedVersion.customerIssues[0].callbackEligibility.readinessState,
    'unverified'
  );
  assert.equal(changedVersion.customerIssues[0].fixes[0].completionAttestationStatus, 'stale');
});

test('getCallbackData rechecks current Fix Version release status', async () => {
  seedActiveSqlAttestation();
  mockState.fixVersions = [{ id: '200', name: '1.0.0', released: false }];
  const result = await invoke('getCallbackData', {});

  assert.equal(result.customerIssues[0].verdict, 'Not Released');
  assert.equal(result.customerIssues[0].fixes[0].completionAttestationStatus, 'active');
});

const createCallback = async () => {
  seedActiveSqlAttestation();
  return invoke('createCallback', { customerIssueKey: 'RL-1' });
};

const callbackRecord = () => mockState.callbacks.get(callbackKey('RL', '10001'));

test('callback workflow requires eligible live evidence and creates one Ready record', async () => {
  seedSqlConfirmedState();
  const unavailable = await invoke('createCallback', { customerIssueKey: 'RL-1' });
  assert.match(unavailable.error, /unverified/i);
  assert.equal(mockState.callbacks.size, 0);

  const created = await createCallback();
  assert.equal(created.ok, true);
  assert.equal(created.record.lifecycleStage, 'Ready');
  assert.equal(created.record.stateVersion, '0');
  assert.match(created.record.evidenceFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(mockState.callbacks.size, 1);
});

test('callback lifecycle follows Ready, Draft Prepared, Approved, Contacted, Customer Resolved', async () => {
  const created = await createCallback();
  const draft = await invoke('prepareCallbackDraft', {
    customerIssueKey: 'RL-1',
    draftContent: 'We have verified the fix and would like to confirm the issue is resolved.',
    expectedStateVersion: created.record.stateVersion,
  });
  assert.equal(draft.record.lifecycleStage, 'Draft prepared');
  assert.equal(draft.record.draftRevision, 1);

  const approved = await invoke('approveCallbackDraft', {
    customerIssueKey: 'RL-1',
    expectedStateVersion: draft.record.stateVersion,
  });
  assert.equal(approved.record.lifecycleStage, 'Approved');
  assert.equal(approved.record.approvedDraftRevision, 1);
  assert.equal(
    approved.record.approvedEvidenceFingerprint,
    approved.record.evidenceFingerprint
  );
  assert.match(approved.record.approvedDraftFingerprint, /^[0-9a-f]{64}$/);

  const contacted = await invoke('recordCallbackContact', {
    customerIssueKey: 'RL-1',
    contactNote: 'Human operator recorded a customer call.',
    expectedStateVersion: approved.record.stateVersion,
  });
  assert.equal(contacted.record.lifecycleStage, 'Contacted');

  const resolved = await invoke('recordCallbackResolution', {
    customerIssueKey: 'RL-1',
    resolutionNote: 'Customer confirmed the issue is resolved.',
    expectedStateVersion: contacted.record.stateVersion,
  });
  assert.equal(resolved.record.lifecycleStage, 'Customer resolved');

  const history = await readCallbackAuditHistory('RL', '10001');
  const persisted = await invoke('getCallbackWorkflowRecord', {
    customerIssueId: '10001',
  });
  assert.equal(persisted.record.lifecycleStage, 'Customer resolved');
  assert.equal(persisted.auditHistory.length, 5);
  assert.deepEqual(history.map((event) => event.eventType), [
    'CALLBACK_CREATED',
    'DRAFT_PREPARED',
    'CALLBACK_APPROVED',
    'CUSTOMER_CONTACT_RECORDED',
    'CUSTOMER_RESOLVED',
  ]);
  assert.ok(history.every((event) => event.actorAccountId === 'admin-1'));
  assert.ok(history.every((event) => Number.isSafeInteger(event.recordedAtMs)));
  assert.equal(history[3].details.contactNote, 'Human operator recorded a customer call.');
  assert.equal(history[4].details.resolutionNote, 'Customer confirmed the issue is resolved.');
});

test('callback workflow read resolver returns audit history only to a project administrator', async () => {
  const created = await createCallback();
  const readable = await invoke('getCallbackWorkflowRecord', {
    customerIssueId: created.record.customerIssueId,
  });
  assert.equal(readable.record.lifecycleStage, 'Ready');
  assert.equal(readable.auditHistory.length, 1);
  assert.equal(readable.auditHistory[0].eventType, 'CALLBACK_CREATED');

  mockState.permission = false;
  const denied = await invoke('getCallbackWorkflowRecord', {
    customerIssueId: created.record.customerIssueId,
  }, 'regular-user');
  assert.match(denied.error, /Project administrator permission is required/);
});

test('callback transitions reject skipped stages and missing human contact or resolution details', async () => {
  const created = await createCallback();
  const prematureApproval = await invoke('approveCallbackDraft', {
    customerIssueKey: 'RL-1',
    expectedStateVersion: created.record.stateVersion,
  });
  assert.match(prematureApproval.error, /Only a Draft prepared callback/);

  const prematureContact = await invoke('recordCallbackContact', {
    customerIssueKey: 'RL-1',
    contactNote: 'Tried too early.',
    expectedStateVersion: created.record.stateVersion,
  });
  assert.match(prematureContact.error, /current stage is Ready/);

  const prematureResolution = await invoke('recordCallbackResolution', {
    customerIssueKey: 'RL-1',
    resolutionNote: 'Tried too early.',
    expectedStateVersion: created.record.stateVersion,
  });
  assert.match(prematureResolution.error, /only be recorded after contact/);
  assert.equal(callbackRecord().state_version, '0');

  const noContactNote = await invoke('recordCallbackContact', {
    customerIssueKey: 'RL-1',
    contactNote: ' ',
    expectedStateVersion: '0',
  });
  assert.match(noContactNote.error, /Customer contact note must be non-empty/);

  const oversizedDraft = await invoke('prepareCallbackDraft', {
    customerIssueKey: 'RL-1',
    draftContent: 'x'.repeat(16_385),
    expectedStateVersion: '0',
  });
  assert.match(oversizedDraft.error, /at most 16384 UTF-8 bytes/);
  assert.equal(callbackRecord().lifecycle_stage, 'Ready');
});

test('project-admin authorization gates every callback write operation', async () => {
  seedActiveSqlAttestation();
  mockState.permission = false;
  const deniedCreate = await invoke('createCallback', { customerIssueKey: 'RL-1' }, 'regular-user');
  assert.match(deniedCreate.error, /Project administrator permission is required/);
  assert.equal(mockState.callbacks.size, 0);

  mockState.permission = true;
  const created = await invoke('createCallback', { customerIssueKey: 'RL-1' });
  mockState.permission = false;
  const requests = [
    ['prepareCallbackDraft', {
      customerIssueKey: 'RL-1',
      draftContent: 'Draft text.',
      expectedStateVersion: created.record.stateVersion,
    }],
    ['approveCallbackDraft', {
      customerIssueKey: 'RL-1',
      expectedStateVersion: created.record.stateVersion,
    }],
    ['recordCallbackContact', {
      customerIssueKey: 'RL-1',
      contactNote: 'Customer contacted.',
      expectedStateVersion: created.record.stateVersion,
    }],
    ['recordCallbackResolution', {
      customerIssueKey: 'RL-1',
      resolutionNote: 'Customer resolved.',
      expectedStateVersion: created.record.stateVersion,
    }],
  ];

  for (const [operation, payload] of requests) {
    const result = await invoke(operation, payload, 'regular-user');
    assert.match(result.error, /Project administrator permission is required/);
  }
  assert.equal(callbackRecord().state_version, '0');
});

test('Jira evidence or permission API failures fail closed without callback writes', async () => {
  seedActiveSqlAttestation();
  mockState.permissionFailure = true;
  const permissionFailure = await invoke('createCallback', {
    customerIssueKey: 'RL-1',
  });
  assert.match(permissionFailure.error, /HTTP 503/);
  assert.equal(mockState.callbacks.size, 0);

  mockState.permissionFailure = false;
  const created = await invoke('createCallback', { customerIssueKey: 'RL-1' });
  mockState.searchFailure = true;
  const evidenceFailure = await invoke('prepareCallbackDraft', {
    customerIssueKey: 'RL-1',
    draftContent: 'Must not be prepared without live evidence.',
    expectedStateVersion: created.record.stateVersion,
  });
  assert.match(evidenceFailure.error, /Could not revalidate current release evidence/);
  assert.equal(callbackRecord().lifecycle_stage, 'Ready');
  assert.equal(callbackRecord().state_version, '0');
});

test('editing an approved draft increments its revision and clears the old approval binding', async () => {
  const created = await createCallback();
  const draft = await invoke('prepareCallbackDraft', {
    customerIssueKey: 'RL-1',
    draftContent: 'Initial draft.',
    expectedStateVersion: created.record.stateVersion,
  });
  const approved = await invoke('approveCallbackDraft', {
    customerIssueKey: 'RL-1',
    expectedStateVersion: draft.record.stateVersion,
  });
  const edited = await invoke('prepareCallbackDraft', {
    customerIssueKey: 'RL-1',
    draftContent: 'Revised draft.',
    expectedStateVersion: approved.record.stateVersion,
  });

  assert.equal(edited.record.lifecycleStage, 'Draft prepared');
  assert.equal(edited.record.draftRevision, 2);
  assert.equal(edited.record.approvedDraftRevision, null);
  assert.equal(edited.record.approvedEvidenceFingerprint, null);
  assert.equal(edited.record.approvedDraftFingerprint, null);
  assert.equal(edited.record.approvalActor, null);
  assert.equal(edited.record.approvalAtMs, null);

  const blockedContact = await invoke('recordCallbackContact', {
    customerIssueKey: 'RL-1',
    contactNote: 'Must not use the former approval.',
    expectedStateVersion: edited.record.stateVersion,
  });
  assert.match(blockedContact.error, /current stage is Draft prepared/);

  const reapproved = await invoke('approveCallbackDraft', {
    customerIssueKey: 'RL-1',
    expectedStateVersion: edited.record.stateVersion,
  });
  assert.equal(reapproved.record.approvedDraftRevision, 2);
});

test('stale release evidence invalidates an Approved callback and recovery requires a new draft', async () => {
  const created = await createCallback();
  const draft = await invoke('prepareCallbackDraft', {
    customerIssueKey: 'RL-1',
    draftContent: 'Approved draft.',
    expectedStateVersion: created.record.stateVersion,
  });
  const approved = await invoke('approveCallbackDraft', {
    customerIssueKey: 'RL-1',
    expectedStateVersion: draft.record.stateVersion,
  });

  mockState.fixStatusId = 'inprogress';
  mockState.fixStatusCategory = 'indeterminate';
  const blocked = await invoke('recordCallbackContact', {
    customerIssueKey: 'RL-1',
    contactNote: 'Should not be recorded.',
    expectedStateVersion: approved.record.stateVersion,
  });
  assert.match(blocked.error, /approval was invalidated/i);
  assert.equal(callbackRecord().lifecycle_stage, 'Ready');
  assert.equal(callbackRecord().approved_draft_revision, null);
  assert.equal(callbackRecord().draft_content, null);
  assert.equal(callbackRecord().draft_revision, 1);

  mockState.fixStatusId = 'done';
  mockState.fixStatusCategory = 'done';
  const blockedRestore = await invoke('recordCallbackContact', {
    customerIssueKey: 'RL-1',
    contactNote: 'Cannot restore the old approval.',
    expectedStateVersion: callbackRecord().state_version,
  });
  assert.match(blockedRestore.error, /Release evidence changed/);

  const newDraft = await invoke('prepareCallbackDraft', {
    customerIssueKey: 'RL-1',
    draftContent: 'Explicitly prepared after evidence recovery.',
    expectedStateVersion: callbackRecord().state_version,
  });
  assert.equal(newDraft.record.draftRevision, 2);
  assert.equal(newDraft.record.lifecycleStage, 'Draft prepared');
});

test('duplicate callback requests are idempotent and do not advance state_version twice', async () => {
  const created = await createCallback();
  const duplicateCreate = await invoke('createCallback', { customerIssueKey: 'RL-1' });
  assert.equal(duplicateCreate.duplicate, true);
  assert.equal(duplicateCreate.record.stateVersion, created.record.stateVersion);

  const payload = {
    customerIssueKey: 'RL-1',
    draftContent: 'Same draft.',
    expectedStateVersion: created.record.stateVersion,
  };
  const draft = await invoke('prepareCallbackDraft', payload);
  const duplicateDraft = await invoke('prepareCallbackDraft', payload);
  assert.equal(duplicateDraft.duplicate, true);
  assert.equal(duplicateDraft.record.stateVersion, draft.record.stateVersion);

  const approvalPayload = {
    customerIssueKey: 'RL-1',
    expectedStateVersion: draft.record.stateVersion,
  };
  const approved = await invoke('approveCallbackDraft', approvalPayload);
  const duplicateApproval = await invoke('approveCallbackDraft', approvalPayload);
  assert.equal(duplicateApproval.duplicate, true);
  assert.equal(duplicateApproval.record.stateVersion, approved.record.stateVersion);

  const contactPayload = {
    customerIssueKey: 'RL-1',
    contactNote: 'Contact recorded.',
    expectedStateVersion: approved.record.stateVersion,
  };
  const contacted = await invoke('recordCallbackContact', contactPayload);
  const duplicateContact = await invoke('recordCallbackContact', contactPayload);
  assert.equal(duplicateContact.duplicate, true);
  assert.equal(duplicateContact.record.stateVersion, contacted.record.stateVersion);

  const resolutionPayload = {
    customerIssueKey: 'RL-1',
    resolutionNote: 'Resolution confirmation recorded.',
    expectedStateVersion: contacted.record.stateVersion,
  };
  const resolved = await invoke('recordCallbackResolution', resolutionPayload);
  const duplicateResolution = await invoke('recordCallbackResolution', resolutionPayload);
  assert.equal(duplicateResolution.duplicate, true);
  assert.equal(duplicateResolution.record.stateVersion, resolved.record.stateVersion);
});

test('state_version compare-and-swap permits only one concurrent callback update', async () => {
  const created = await createCallback();
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  mockState.callbackSelectBarrier = { remaining: 2, promise, release };

  const results = await Promise.all([
    invoke('prepareCallbackDraft', {
      customerIssueKey: 'RL-1',
      draftContent: 'First concurrent draft.',
      expectedStateVersion: created.record.stateVersion,
    }),
    invoke('prepareCallbackDraft', {
      customerIssueKey: 'RL-1',
      draftContent: 'Second concurrent draft.',
      expectedStateVersion: created.record.stateVersion,
    }),
  ]);

  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(results.filter((result) => result.error).length, 1);
  assert.equal(callbackRecord().state_version, '1');
  mockState.callbackSelectBarrier = null;
});

test('callback SQL failures preserve the previous committed state and recover lost responses', async () => {
  seedActiveSqlAttestation();
  mockState.failNextCallbackSql = 'insert-before';
  const failedCreate = await invoke('createCallback', { customerIssueKey: 'RL-1' });
  assert.match(failedCreate.error, /callback SQL insert failure/);
  assert.equal(mockState.callbacks.size, 0);

  const created = await invoke('createCallback', { customerIssueKey: 'RL-1' });
  mockState.failNextCallbackSql = 'update-before';
  const failedDraft = await invoke('prepareCallbackDraft', {
    customerIssueKey: 'RL-1',
    draftContent: 'Retryable draft.',
    expectedStateVersion: created.record.stateVersion,
  });
  assert.match(failedDraft.error, /callback SQL update failure/);
  assert.equal(callbackRecord().lifecycle_stage, 'Ready');

  mockState.failNextCallbackSql = 'update-after';
  const recoveredDraft = await invoke('prepareCallbackDraft', {
    customerIssueKey: 'RL-1',
    draftContent: 'Committed despite response loss.',
    expectedStateVersion: created.record.stateVersion,
  });
  assert.equal(recoveredDraft.ok, true);
  assert.equal(recoveredDraft.record.lifecycleStage, 'Draft prepared');
});

test('callback audit write failures do not mutate SQL and audit-chain tampering is rejected', async () => {
  const created = await createCallback();
  mockState.failNextCallbackAuditWrite = true;
  const failedDraft = await invoke('prepareCallbackDraft', {
    customerIssueKey: 'RL-1',
    draftContent: 'Audit must be written first.',
    expectedStateVersion: created.record.stateVersion,
  });
  assert.match(failedDraft.error, /callback audit write failure/);
  assert.equal(callbackRecord().lifecycle_stage, 'Ready');
  assert.equal((await readCallbackAuditHistory('RL', '10001')).length, 1);

  const eventKey = callbackRecord().latest_audit_event_key;
  const original = mockState.kvs.get(eventKey);
  mockState.kvs.set(eventKey, { ...original, previousEventKey: 'tampered-event-key' });
  await assert.rejects(
    readCallbackAuditHistory('RL', '10001'),
    /hash|initial event|referenced by SQL/
  );
});

test('getCallbackWorkflowRecord logs sanitized SQL diagnostics and preserves existing evidence on missing table error', async (t) => {
  seedActiveSqlAttestation();
  const evidenceBefore = copy([...mockState.sql.entries()]);
  const sqlError = Object.assign(new Error('Unknown SQL execution error'), {
    name: 'ForgeSQLError',
    code: 'SQL_EXECUTION_ERROR',
    responseDetails: { status: 400, statusText: 'Bad Request', traceId: 'trace-rl-404' },
    context: { debug: "Table 'app_db.release_loop_callbacks' doesn't exist" },
  });
  mockState.failNextCallbackSql = sqlError;
  const errorLog = t.mock.method(console, 'error', () => {});

  const result = await invoke('getCallbackWorkflowRecord', { customerIssueId: '10001' });

  assert.equal(result.error, 'Unknown SQL execution error');
  assert.deepEqual([...mockState.sql.entries()], evidenceBefore);
  assert.equal(errorLog.mock.calls.length, 1);
  const [, projectKey, message, diagnostics] = errorLog.mock.calls[0].arguments;
  assert.equal(projectKey, 'RL');
  assert.equal(message, 'Unknown SQL execution error');
  assert.deepEqual(diagnostics, {
    operation: 'readCallbackRecord',
    table: 'release_loop_callbacks',
    message: 'Unknown SQL execution error',
    code: 'SQL_EXECUTION_ERROR',
    status: 400,
    traceId: 'trace-rl-404',
    debug: "Table '[redacted]' doesn't exist",
  });
});
