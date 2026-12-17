
import api, { route } from '@forge/api';

export function messageLogger(payload) {
  console.log(`Logging message: ${payload.message}`);
}

// Existing diagnostic: keep this until the new action is tested.
export async function graphEcho() {
  try {
    const response = await api.asUser().requestJira(
      route`/rest/api/3/issue/MOBL-55?fields=summary,status,issuetype,assignee,reporter,description,created,duedate,resolutiondate,fixVersions`,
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
  const issueKey = payload.issueKey?.trim().toUpperCase();

  const confirmedFixKeys = (payload.confirmedFixKeys ?? '')
    .split(',')
    .map(key => key.trim().toUpperCase())
    .filter(Boolean);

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

    const linkedKeys = [
      ...new Set((fields.issuelinks ?? []).map(link =>
        (link.inwardIssue ?? link.outwardIssue)?.key
      ).filter(Boolean))
    ];

    const linkedIssues = (fields.issuelinks ?? []).map(link => {
      const linked = link.inwardIssue ?? link.outwardIssue;

      return {
        key: linked?.key ?? null,
        summary: linked?.fields?.summary ?? null,
        linkType: link.type?.name ?? null,
      };
    });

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

    if (confirmedFixKeys.length === 0) {
      return {
        success: true,
        verdict: 'Unverified',
        reason: 'No linked issues have been confirmed as actual fixes by a human.',
        customerIssue,
        linkedIssues,
      };
    }

    const invalidKeys = confirmedFixKeys.filter(
      key => !linkedKeys.includes(key)
    );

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

    for (const key of confirmedFixKeys) {
      const fixResponse = await api.asUser().requestJira(
        route`/rest/api/3/issue/${key}?fields=summary,status,issuetype,fixVersions,resolution`,
        { headers: { Accept: 'application/json' } }
      );

      if (!fixResponse.ok) {
        return {
          success: true,
          verdict: 'Unverified',
          reason: `Could not verify Jira evidence for ${key}.`,
          customerIssue,
          linkedIssues,
        };
      }

      const fix = await fixResponse.json();
      const fixFields = fix.fields;

      const status = fixFields.status?.name ?? 'Unknown';
      const complete = ['done', 'resolved', 'closed'].includes(
        status.toLowerCase()
      );

      const versions = (fixFields.fixVersions ?? []).map(v => ({
        name: v.name,
        released: v.released,
        releaseDate: v.releaseDate,
      }));

      const released = complete && versions.some(v => v.released === true);

      fixEvidence.push({
        key: fix.key,
        summary: fixFields.summary,
        status,
        complete,
        fixVersions: versions,
        released,
      });
    }

    const releasedCount = fixEvidence.filter(f => f.released).length;

    let verdict;
    let reason;

    if (releasedCount === fixEvidence.length) {
      verdict = 'Fix Released';
      reason = 'All human-confirmed fixes are complete and assigned to released versions.';
    } else if (releasedCount > 0) {
      verdict = 'Partial';
      reason = 'Some confirmed fixes are released, while others are not.';
    } else {
      verdict = 'Not Released';
      reason = 'No confirmed fix has evidence of completion in a released version.';
    }

    return {
      success: true,
      verdict,
      reason,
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
