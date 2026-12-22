import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';

const mockState = {
  issueStatus: 200,
  projectData: null,
  jiraCalls: 0,
  evidenceCalls: [],
  graphCalls: [],
  graphHandler: null,
};

const copy = (value) => structuredClone(value);
const route = (strings, ...values) =>
  strings.reduce((result, part, index) =>
    result + part + (values[index] === undefined ? '' : values[index]), '');

function response(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return copy(data);
    },
    async text() {
      return typeof data === 'string' ? data : JSON.stringify(data);
    },
  };
}

const api = {
  asUser() {
    return {
      async requestJira() {
        mockState.jiraCalls += 1;
        if (mockState.issueStatus !== 200) {
          return response('Forbidden', mockState.issueStatus);
        }
        return response({
          id: '10001',
          key: 'RL-1',
          fields: {
            project: { key: 'RL' },
            summary: 'Customer call issue',
            status: { name: 'Open' },
            issuetype: { id: '100', name: 'Customer Bug' },
          },
        });
      },
      async requestTeamworkGraph(query, variables, operationName) {
        mockState.graphCalls.push({ query, variables: copy(variables), operationName });
        if (mockState.graphHandler) {
          return mockState.graphHandler(query, variables, operationName);
        }
        return response({
          data: {
            jiraWorkItemHierarchy: {
              edges: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        });
      },
    };
  },
};

mock.module('@forge/api', { exports: { default: api, route } });
mock.module('../src/release-callbacks.js', {
  exports: {
    async getCallbackDataForProject(projectKey, options) {
      mockState.evidenceCalls.push({ projectKey, options: copy(options) });
      return copy(mockState.projectData);
    },
  },
});

const { checkReleaseEvidence } = await import('../src/rovo-agent.js');

const fix = (overrides = {}) => ({
  key: 'RL-2',
  summary: 'Engineering change',
  linkType: 'relates to',
  confirmed: true,
  status: 'Done',
  statusCategory: 'done',
  resolution: null,
  fixVersions: [{ name: '1.0.0', released: true }],
  completionAttestationStatus: 'active',
  completionEvidenceReference: 'https://example.test/change/123',
  ...overrides,
});

const projectData = (verdict, fixes, overrides = {}) => ({
  classificationRequired: false,
  customerIssues: [{
    key: 'RL-1',
    summary: 'Customer call issue',
    status: 'Open',
    verdict,
    reason: `Backend reason for ${verdict}.`,
    confirmedFixKeys: fixes.filter((item) => item.confirmed).map((item) => item.key),
    releasedVersions: fixes.flatMap((item) =>
      (item.fixVersions || [])
        .filter((version) => version.released)
        .map((version) => version.name)
    ),
    fixes,
  }],
  ...overrides,
});

afterEach(() => {
  mockState.issueStatus = 200;
  mockState.projectData = null;
  mockState.jiraCalls = 0;
  mockState.evidenceCalls = [];
  mockState.graphCalls = [];
  mockState.graphHandler = null;
});

test('Rovo uses persisted evidence and returns human-review drafts for all verdicts', async () => {
  const cases = [
    {
      backendVerdict: 'Fix Released',
      expectedVerdict: 'Released',
      fixes: [fix()],
      draftText: 'does not confirm production deployment',
    },
    {
      backendVerdict: 'Partial',
      expectedVerdict: 'Partial',
      fixes: [
        fix(),
        fix({
          key: 'RL-3',
          confirmed: true,
          completionAttestationStatus: 'missing',
          fixVersions: [{ name: '2.0.0', released: false }],
        }),
      ],
      draftText: 'incomplete or unverified',
    },
    {
      backendVerdict: 'Unverified',
      expectedVerdict: 'Unverified',
      fixes: [fix({ completionAttestationStatus: 'stale' })],
      draftText: 'stale because the related Jira data changed',
    },
    {
      backendVerdict: 'Not Released',
      expectedVerdict: 'Not Released',
      fixes: [fix({
        completionAttestationStatus: 'revoked',
        completionEvidenceReference: null,
        fixVersions: [{ name: '2.0.0', released: false }],
      })],
      draftText: 'cannot yet confirm that the issue is resolved',
    },
  ];

  for (const item of cases) {
    mockState.projectData = projectData(item.backendVerdict, item.fixes);
    const result = await checkReleaseEvidence({ issueKey: 'rl-1' });

    assert.equal(result.success, true);
    assert.equal(result.verdict, item.expectedVerdict);
    assert.match(result.customerResponseDraft, new RegExp(item.draftText));
    assert.equal(result.humanApprovalRequired, true);
    assert.equal(result.messageSent, false);
    assert.match(result.approvalNotice, /human must approve/i);
    assert.equal(result.confirmedFixes.length, item.fixes.length);
    assert.equal(result.confirmedFixes[0].completionAttestationStatus, item.fixes[0].completionAttestationStatus);
    assert.deepEqual(mockState.evidenceCalls.at(-1), {
      projectKey: 'RL',
      options: { issueKey: 'RL-1', includePermissionCheck: false },
    });
  }
});

test('Rovo ignores user-supplied fix confirmations and reports missing or stale evidence', async () => {
  mockState.projectData = projectData('Unverified', [
    fix({
      confirmed: false,
      completionAttestationStatus: 'missing',
    }),
  ]);
  const unconfirmed = await checkReleaseEvidence({
    issueKey: 'RL-1',
    confirmedFixKeys: 'RL-2',
  });
  assert.equal(unconfirmed.verdict, 'Unverified');
  assert.deepEqual(unconfirmed.confirmedFixKeys, []);

  mockState.projectData = projectData('Unverified', [
    fix({ completionAttestationStatus: 'missing' }),
  ]);
  const missing = await checkReleaseEvidence({ issueKey: 'RL-1' });
  assert.match(missing.reason, /Unverified/);
  assert.match(missing.customerResponseDraft, /not yet been recorded/);

  mockState.projectData = projectData('Unverified', [
    fix({ completionAttestationStatus: 'stale' }),
  ]);
  const stale = await checkReleaseEvidence({ issueKey: 'RL-1' });
  assert.match(stale.customerResponseDraft, /stale/i);
});

test('Rovo fails closed when the acting user cannot read the Jira issue', async () => {
  mockState.issueStatus = 403;
  const result = await checkReleaseEvidence({ issueKey: 'RL-1' });

  assert.equal(result.success, false);
  assert.equal(result.status, 403);
  assert.match(result.error, /Forbidden/);
  assert.equal(mockState.jiraCalls, 1);
  assert.equal(mockState.evidenceCalls.length, 0);
});

test('Rovo rejects malformed issue keys without calling Jira', async () => {
  const result = await checkReleaseEvidence({ issueKey: 'not-an-issue' });

  assert.equal(result.success, false);
  assert.match(result.error, /valid Jira issue key/);
  assert.equal(mockState.jiraCalls, 0);
});

const forgeContext = {
  installContext: 'ari:cloud:jira::site/c398f8d3-984e-446e-b479-84467810d395',
};

test('Rovo includes advisory Teamwork Graph work-item context without altering deterministic verdict', async () => {
  mockState.projectData = projectData('Fix Released', [
    fix({ id: '10002', key: 'RL-2' }),
  ]);
  mockState.graphHandler = async () => response({
    data: {
      jiraWorkItemHierarchy: {
        edges: [
          {
            node: {
              __typename: 'JiraWorkItem',
              id: 'ari:cloud:jira:c398f8d3-984e-446e-b479-84467810d395:issue/10002',
              key: 'RL-2',
              summary: 'Engineering change',
              status: { name: 'Done' },
            },
          },
          {
            node: {
              __typename: 'JiraWorkItem',
              id: 'ari:cloud:jira:c398f8d3-984e-446e-b479-84467810d395:issue/10003',
              key: 'RL-3',
              summary: 'Related engineering follow-up',
              status: { name: 'In Progress' },
            },
          },
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
  });

  const result = await checkReleaseEvidence({ issueKey: 'RL-1' }, forgeContext);

  assert.equal(result.success, true);
  assert.equal(result.verdict, 'Released');
  assert.equal(result.humanApprovalRequired, true);
  assert.equal(result.messageSent, false);
  assert.equal(result.advisoryContext.available, true);
  assert.equal(result.advisoryContext.advisoryOnly, true);
  assert.equal(result.advisoryContext.source, 'Atlassian Teamwork Graph');
  assert.match(result.advisoryContext.disclaimer, /does not determine release verdicts/i);
  assert.deepEqual(
    result.advisoryContext.linkedWorkItems.map((item) => item.key),
    ['RL-2', 'RL-3']
  );
  assert.deepEqual(result.advisoryContext.linkedWorkItemsPagination, {
    pagesFetched: 1,
    hasMore: false,
  });
  assert.equal(mockState.graphCalls.length, 1);
  assert.equal(mockState.graphCalls[0].operationName, 'releaseLoop_getJiraWorkItemHierarchy');
  assert.match(mockState.graphCalls[0].query, /^query releaseLoop_getJiraWorkItemHierarchy\b/);
});

test('Rovo handles empty and partial Teamwork Graph results gracefully', async () => {
  mockState.projectData = projectData('Unverified', [
    fix({ id: '10002', key: 'RL-2', completionAttestationStatus: 'missing' }),
  ]);
  mockState.graphHandler = async () => response({
    data: {
      jiraWorkItemHierarchy: {
        edges: [],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
  });

  const emptyResult = await checkReleaseEvidence({ issueKey: 'RL-1' }, forgeContext);
  assert.equal(emptyResult.success, true);
  assert.equal(emptyResult.verdict, 'Unverified');
  assert.equal(emptyResult.advisoryContext.available, false);
  assert.deepEqual(emptyResult.advisoryContext.linkedWorkItems, []);
  assert.match(emptyResult.advisoryContext.unavailableReason, /no linked work items/i);

  mockState.graphHandler = async () => response({
    data: {
      jiraWorkItemHierarchy: {
        edges: [
          {
            node: {
              __typename: 'JiraWorkItem',
              id: 'ari:cloud:jira:c398f8d3-984e-446e-b479-84467810d395:issue/10001',
              key: 'RL-1',
              summary: 'Self edge ignored',
              status: 'Open',
            },
          },
          {
            node: {
              __typename: 'JiraWorkItem',
              id: 'ari:cloud:jira:c398f8d3-984e-446e-b479-84467810d395:issue/10004',
              key: 'RL-4',
              summary: 'Valid linked work item',
              status: null,
            },
          },
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
  });

  const partialResult = await checkReleaseEvidence({ issueKey: 'RL-1' }, forgeContext);
  assert.equal(partialResult.success, true);
  assert.equal(partialResult.verdict, 'Unverified');
  assert.equal(partialResult.advisoryContext.available, true);
  assert.deepEqual(
    partialResult.advisoryContext.linkedWorkItems.map((item) => item.key),
    ['RL-4']
  );
});

test('Rovo fails gracefully on Teamwork Graph API errors, permission failures, and malformed responses', async () => {
  const errorCases = [
    {
      name: 'HTTP 403 permission failure',
      handler: async () => response('Forbidden', 403),
      reasonPattern: /HTTP 403/,
    },
    {
      name: 'HTTP 500 API error',
      handler: async () => response('Internal Server Error', 500),
      reasonPattern: /HTTP 500/,
    },
    {
      name: 'GraphQL errors payload',
      handler: async () => response({ errors: [{ message: 'Graph node inaccessible' }], data: null }),
      reasonPattern: /GraphQL errors/,
    },
    {
      name: 'malformed JSON body',
      handler: async () => ({ ok: true, status: 200, async json() { return 'not-an-object'; } }),
      reasonPattern: /malformed response/,
    },
    {
      name: 'thrown network error',
      handler: async () => { throw new Error('Network timeout'); },
      reasonPattern: /Network timeout/,
    },
  ];

  for (const testCase of errorCases) {
    mockState.projectData = projectData('Partial', [
      fix({ id: '10002', key: 'RL-2' }),
    ]);
    mockState.graphHandler = testCase.handler;

    const result = await checkReleaseEvidence({ issueKey: 'RL-1' }, forgeContext);
    assert.equal(result.success, true, testCase.name);
    assert.equal(result.verdict, 'Partial', testCase.name);
    assert.equal(result.advisoryContext.available, false, testCase.name);
    assert.equal(result.advisoryContext.advisoryOnly, true, testCase.name);
    assert.match(result.advisoryContext.unavailableReason, testCase.reasonPattern, testCase.name);
  }
});

test('Rovo paginates jiraWorkItemHierarchy relationships and preserves deterministic verdict', async () => {
  mockState.projectData = projectData('Unverified', []);
  mockState.graphHandler = async (query, variables) => {
    if (!query.includes('jiraWorkItemHierarchy')) {
      return response({ data: { jiraWorkItem: null } });
    }
    if (!variables.after) {
      return response({
        data: {
          jiraWorkItemHierarchy: {
            edges: [
              {
                node: {
                  __typename: 'JiraWorkItem',
                  id: 'ari:cloud:jira:c398f8d3-984e-446e-b479-84467810d395:issue/10010',
                  key: 'RL-10',
                  summary: 'First linked item',
                  status: { name: 'To Do' },
                },
              },
            ],
            pageInfo: { hasNextPage: true, endCursor: 'cursor-page-2' },
          },
        },
      });
    }
    return response({
      data: {
        jiraWorkItemHierarchy: {
          edges: [
            {
              node: {
                __typename: 'JiraWorkItem',
                id: 'ari:cloud:jira:c398f8d3-984e-446e-b479-84467810d395:issue/10010',
                key: 'RL-10',
                summary: 'Duplicate across pages',
                status: { name: 'To Do' },
              },
            },
            {
              node: {
                __typename: 'JiraWorkItem',
                id: 'ari:cloud:jira:c398f8d3-984e-446e-b479-84467810d395:issue/10011',
                key: 'RL-11',
                summary: 'Second page linked item',
                status: { name: 'Done' },
              },
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    });
  };

  const result = await checkReleaseEvidence({ issueKey: 'RL-1' }, forgeContext);

  assert.equal(result.success, true);
  assert.equal(result.verdict, 'Unverified');
  assert.deepEqual(result.confirmedFixKeys, []);
  assert.equal(result.advisoryContext.available, true);
  assert.deepEqual(
    result.advisoryContext.linkedWorkItems.map((item) => item.key),
    ['RL-10', 'RL-11']
  );
  assert.deepEqual(result.advisoryContext.linkedWorkItemsPagination, {
    pagesFetched: 2,
    hasMore: false,
  });
});

test('Rovo falls back cleanly when Teamwork Graph status field requires subfields or kinds are unsupported', async () => {
  mockState.projectData = projectData('Fix Released', [fix({ id: '10002', key: 'RL-2' })]);
  mockState.graphHandler = async (query) => {
    if (query.includes('LINKED')) {
      return response({
        errors: [{
          message: 'An operation is not implemented: In evaluation not implemented yet',
          extensions: { code: 'OperationNotSupported' },
        }],
        data: null,
      });
    }
    return response({
      data: {
        jiraWorkItemHierarchy: {
          edges: [
            {
              node: {
                __typename: 'JiraWorkItem',
                id: 'ari:cloud:jira:c398f8d3-984e-446e-b479-84467810d395:issue/10002',
                key: 'RL-2',
                summary: 'Engineering change',
                status: { name: 'Done' },
              },
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    });
  };

  const result = await checkReleaseEvidence({ issueKey: 'RL-1' }, forgeContext);
  assert.equal(result.success, true);
  assert.equal(result.verdict, 'Released');
  assert.equal(result.advisoryContext.available, true);
  assert.equal(result.advisoryContext.linkedWorkItems[0].status, 'Done');
});
