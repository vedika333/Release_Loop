import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';

const mockState = {
  issueStatus: 200,
  projectData: null,
  jiraCalls: 0,
  evidenceCalls: [],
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
          key: 'RL-1',
          fields: {
            project: { key: 'RL' },
            summary: 'Customer call issue',
            status: { name: 'Open' },
            issuetype: { id: '100', name: 'Customer Bug' },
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
