
import api, { route } from '@forge/api';
import { calculateVerdict } from './release-verdict.mjs';
import { getCallbackDataForProject } from './release-callbacks.js';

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

const normalizeVerdict = (verdict) => (
  verdict === 'Fix Released' ? 'Released' : verdict
);

export function createCustomerDraft({
  verdict,
  customerIssue,
  releasedVersions = [],
  confirmedFixes = [],
}) {
  const issueDescription = customerIssue.summary
    ? `your reported issue, "${customerIssue.summary}"`
    : `your reported issue ${customerIssue.key}`;
  const versions = releasedVersions.length
    ? releasedVersions.join(', ')
    : 'the currently verified released Jira Fix Version(s)';
  const statuses = new Set(confirmedFixes.map(
    (fix) => fix.completionAttestationStatus
  ));
  const evidenceGaps = [];
  if (statuses.has('stale')) {
    evidenceGaps.push('Some completion evidence is stale because the related Jira data changed and must be re-verified.');
  }
  if (statuses.has('missing')) {
    evidenceGaps.push('Required completion evidence has not yet been recorded for all confirmed fixes.');
  }
  if (statuses.has('unavailable') || statuses.has('invalid')) {
    evidenceGaps.push('We could not verify all of the current completion evidence.');
  }
  if (statuses.has('revoked')) {
    evidenceGaps.push('A previously recorded completion approval has been revoked and must be reviewed.');
  }
  const evidenceGap = evidenceGaps.join(' ');
  switch (verdict) {
    case 'Released':
      return `Our engineering records show that the confirmed fixes for ${issueDescription} meet Release Loop's completion checks and are included in Jira Fix Version(s) marked Released: ${versions}. This confirms Jira release status only; it does not confirm production deployment or arrival in your environment. We are verifying the rollout before confirming resolution.`;
    case 'Partial':
      return `Our records show that at least one confirmed fix for ${issueDescription} is included in a Jira Fix Version marked Released, but evidence for other confirmed fixes is incomplete or unverified.${evidenceGap ? ` ${evidenceGap}` : ''} We are checking the remaining evidence before confirming an overall resolution.`;
    case 'Not Released':
      return `We are still checking the engineering work for ${issueDescription}. Current verified records do not meet Release Loop's criteria for a released fix, so we cannot yet confirm that the issue is resolved.${evidenceGap ? ` ${evidenceGap}` : ''}`;
    case 'Unverified':
    default:
      return `We do not yet have enough verified evidence to confirm a successful fix for ${issueDescription}. ${evidenceGap || 'No engineering issue has yet been confirmed as an actual fix.'} We are checking the details with engineering and will follow up when the evidence has been verified.`;
  }
}

export async function checkReleaseEvidence(payload) {
  const issueKey = typeof payload?.issueKey === 'string'
    ? payload.issueKey.trim().toUpperCase()
    : '';

  if (!issueKey || !/^[A-Z][A-Z0-9_]*-\d+$/.test(issueKey)) {
    return { success: false, error: 'Enter a valid Jira issue key.' };
  }

  try {
    const response = await api.asUser().requestJira(
      route`/rest/api/3/issue/${issueKey}?fields=project,summary,status,issuetype`,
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
    const projectKey = issue.fields?.project?.key;
    if (!projectKey) {
      return {
        success: false,
        error: 'Jira did not return the project for this issue.',
      };
    }

    const projectData = await getCallbackDataForProject(projectKey, {
      issueKey,
      includePermissionCheck: false,
    });
    if (!projectData || projectData.error) {
      return {
        success: false,
        error: projectData?.error || 'Release evidence could not be loaded.',
      };
    }

    const evidence = projectData.customerIssues?.find(
      (customerIssue) => customerIssue.key === issueKey
    );
    const customerIssue = {
      key: issue.key || issueKey,
      summary: evidence?.summary || issue.fields?.summary || 'Summary unavailable',
      status: evidence?.status || issue.fields?.status?.name || 'Unknown',
    };
    const confirmedFixes = (evidence?.fixes || [])
      .filter((fix) => fix.confirmed)
      .map((fix) => ({
        key: fix.key,
        summary: fix.summary,
        status: fix.status,
        statusCategory: fix.statusCategory,
        resolution: fix.resolution,
        fixVersions: fix.fixVersions,
        completionAttestationStatus: fix.completionAttestationStatus || 'missing',
        completionEvidenceReference: fix.completionEvidenceReference || null,
        completionEvidenceExplanation: fix.completionEvidenceExplanation || null,
        completionApprovedBy: fix.completionApprovedBy || null,
        completionApprovedAt: fix.completionApprovedAt || null,
        completionRevocationReason: fix.completionRevocationReason || null,
      }));
    const verdict = normalizeVerdict(
      evidence?.verdict ||
      calculateVerdict([], { requireCompletionAttestation: true }).verdict
    );
    const reason = evidence?.reason || (
      projectData.classificationRequired
        ? 'Customer issue classification has not been configured for this project.'
        : 'This issue is not included in the configured customer issue types.'
    );
    const releasedVersions = evidence?.releasedVersions || [];
    const draft = createCustomerDraft({
      verdict,
      customerIssue,
      releasedVersions,
      confirmedFixes,
    });

    return {
      success: true,
      verdict,
      reason,
      customerIssue,
      linkedIssues: (evidence?.fixes || []).map((fix) => ({
        key: fix.key,
        summary: fix.summary,
        linkType: fix.linkType,
        confirmed: fix.confirmed === true,
      })),
      confirmedFixKeys: confirmedFixes.map((fix) => fix.key),
      confirmedFixes,
      releasedVersions,
      customerResponseDraft: draft,
      humanApprovalRequired: true,
      messageSent: false,
      approvalNotice: 'Draft only. A human must approve it and verify production deployment before sending or describing the issue as resolved.',
      disclaimer: 'Jira Fix Version release status does not prove production deployment or customer receipt.',
    };
  } catch (error) {
    console.error('Release Loop evidence error:', error);
    return { success: false, error: error.message };
  }
}
