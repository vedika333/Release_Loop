
import api, { route } from '@forge/api';
import { calculateVerdict } from './release-verdict.mjs';

export function messageLogger(payload) {
  console.log(`Logging message: ${payload.message}`);
}

// Existing diagnostic: keep this until the new action is tested.
export async function graphEcho(payload) {
  const issueKey = typeof payload?.issueKey === 'string'
    ? payload.issueKey.trim().toUpperCase()
    : '';
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(issueKey)) {
    return { success: false, error: 'Enter a valid Jira issue key.' };
  }

  try {
    const response = await api.asUser().requestJira(
      route`/rest/api/3/issue/${issueKey}?fields=summary,status,issuetype,assignee,reporter,description,created,duedate,resolutiondate,fixVersions`,
      {
        headers: { Accept: 'application/json' },
      }
    );

    if (!response.ok) {
      return {
        success: false,
        status: response.status,
        error: await response.text(),
      };
    }

    const issue = await response.json();

    return {
      success: true,
      key: issue.key,
      summary: issue.fields.summary,
      status: issue.fields.status?.name,
      issueType: issue.fields.issuetype?.name,
      assignee: issue.fields.assignee?.displayName ?? null,
      reporter: issue.fields.reporter?.displayName ?? null,
      created: issue.fields.created,
      dueDate: issue.fields.duedate,
      resolutionDate: issue.fields.resolutiondate,
      fixVersions: issue.fields.fixVersions?.map(version => ({
        name: version.name,
        released: version.released,
        releaseDate: version.releaseDate,
      })),
    };
  } catch (error) {
    console.error('Jira REST API error:', error);
    return { success: false, error: error.message };
  }
}

// New Release Loop action: fetch a customer issue and its linked issues.

export async function checkReleaseEvidence(payload) {
  const issueKey = typeof payload?.issueKey === 'string'
    ? payload.issueKey.trim().toUpperCase()
    : '';

  const confirmedFixKeys = (typeof payload?.confirmedFixKeys === 'string'
    ? payload.confirmedFixKeys
    : '')
    .split(',')
    .map(key => key.trim().toUpperCase())
    .filter(Boolean);
  const uniqueConfirmedFixKeys = [...new Set(confirmedFixKeys)];

  if (!issueKey || !/^[A-Z][A-Z0-9_]*-\d+$/.test(issueKey)) {
    return { success: false, error: 'Enter a valid Jira issue key.' };
  }

  try {
    const response = await api.asUser().requestJira(
      route`/rest/api/3/issue/${issueKey}?fields=summary,status,issuetype,fixVersions,resolution,issuelinks`,
      { headers: { Accept: 'application/json' } }
    );

    if (!response.ok) {
      return {
        success: false,
        status: response.status,
        error: await response.text(),
      };
    }

    const issue = await response.json();
    const fields = issue.fields;

    const linkedIssues = (fields.issuelinks ?? []).flatMap(link => {
      const linked = link.inwardIssue ?? link.outwardIssue;
      if (!linked?.key) return [];
      return {
        key: linked.key,
        summary: linked?.fields?.summary ?? null,
        linkType: link.type?.name ?? null,
      };
    });
    const linkedKeys = new Set(linkedIssues.map(link => link.key));

    const customerIssue = {
      key: issue.key,
      summary: fields.summary,
      status: fields.status?.name ?? null,
      fixVersions: fields.fixVersions?.map(v => ({
        name: v.name,
        released: v.released,
        releaseDate: v.releaseDate,
      })) ?? [],
    };

    if (uniqueConfirmedFixKeys.length === 0) {
      const verdict = calculateVerdict([]);
      return {
        success: true,
        ...verdict,
        customerIssue,
        linkedIssues,
      };
    }

    const invalidKeys = uniqueConfirmedFixKeys.filter(key => !linkedKeys.has(key));

    if (invalidKeys.length > 0) {
      return {
        success: true,
        verdict: 'Unverified',
        reason: 'Some confirmed fix keys are not linked to the customer issue.',
        invalidKeys,
        customerIssue,
        linkedIssues,
      };
    }

    const fixEvidence = [];

    for (const key of uniqueConfirmedFixKeys) {
      const fixResponse = await api.asUser().requestJira(
        route`/rest/api/3/issue/${key}?fields=summary,status,issuetype,fixVersions,resolution`,
        { headers: { Accept: 'application/json' } }
      );

      if (!fixResponse.ok) {
        fixEvidence.push({
          key,
          error: `Jira issue lookup failed (HTTP ${fixResponse.status}): ${await fixResponse.text()}`,
        });
        continue;
      }

      const fix = await fixResponse.json();
      const fixFields = fix.fields;
      const versions = (fixFields?.fixVersions ?? []).map(v => ({
        name: v.name,
        released: v.released === true,
        releaseDate: v.releaseDate ?? null,
      }));

      fixEvidence.push({
        key: fix.key,
        summary: fixFields?.summary ?? null,
        status: fixFields?.status?.name ?? 'Unknown',
        statusCategory: fixFields?.status?.statusCategory?.key ?? null,
        resolution: fixFields?.resolution?.name ?? null,
        fixVersions: versions,
      });
    }

    const verdict = calculateVerdict(fixEvidence);

    return {
      success: true,
      ...verdict,
      customerIssue,
      linkedIssues,
      confirmedFixes: fixEvidence,
      disclaimer: 'Jira release status does not prove production deployment or customer receipt.',
    };

  } catch (error) {
    console.error('Release Loop evidence error:', error);
    return { success: false, error: error.message };
  }
}
