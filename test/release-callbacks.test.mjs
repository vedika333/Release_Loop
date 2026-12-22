import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';

const mockState = {
  kvs: new Map(),
  sql: new Map(),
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
  failNextLegacyWrite: false,
  failNextSqlUpdate: null,
  selectBarrier: null,
  permissionCalls: 0,
};

const pairKey = (projectKey, customerIssueId, fixIssueId) =>
  JSON.stringify([projectKey, customerIssueId, fixIssueId]);

const copy = (value) => structuredClone(value);

const kvs = {
  async get(key) {
    return copy(mockState.kvs.get(key));
  },
  async set(key, value, options) {
    if (key.includes('evidence-event') && mockState.failNextEventWrite) {
      mockState.failNextEventWrite = false;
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
  mockState.selectBarrier = null;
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
  assert.equal(result.callbackQueue[0].key, 'RL-1');
  assert.equal(result.callbackQueue[0].priorityRank, 1);
  assert.match(result.customerIssues[0].reason, /active Release Loop completion attestation/);
  assert.doesNotMatch(result.customerIssues[0].reason, /successful resolution/i);
  assert.match(result.customerIssues[0].reason, /does not assert that Jira Resolution is set/);
  assert.equal(result.customerIssues[0].fixes[0].completionAttestationStatus, 'active');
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
