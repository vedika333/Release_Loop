export const ISSUE_PANEL_HIERARCHY_QUERY = `
  query releaseLoop_getJiraWorkItemHierarchy($id: ID!, $first: Int) {
    jiraWorkItemHierarchy(
      id: $id
      kinds: [BLOCKED_BY, BLOCKS, LINKED, CHILD, PARENT]
      first: $first
    ) {
      edges {
        node {
          __typename
          ... on JiraWorkItem {
            id
            key
            summary
            status {
              name
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`.trim();

export const ISSUE_PANEL_HIERARCHY_FALLBACK_QUERIES = [
  ISSUE_PANEL_HIERARCHY_QUERY,
  `
  query releaseLoop_getJiraWorkItemHierarchy($id: ID!, $first: Int) {
    jiraWorkItemHierarchy(
      id: $id
      first: $first
    ) {
      edges {
        node {
          __typename
          ... on JiraWorkItem {
            id
            key
            summary
            status {
              name
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
  `.trim(),
  `
  query releaseLoop_getJiraWorkItemHierarchy($id: ID!, $first: Int) {
    jiraWorkItemHierarchy(
      id: $id
      kinds: [CHILD, PARENT]
      first: $first
    ) {
      edges {
        node {
          __typename
          ... on JiraWorkItem {
            id
            key
            summary
            status {
              name
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
  `.trim(),
];

export function isRecoverableTeamworkGraphError(result) {
  const errors = result?.errors;
  if (!Array.isArray(errors) || errors.length === 0) return false;
  return errors.some((err) => {
    const msg = typeof err?.message === 'string' ? err.message : '';
    const code = typeof err?.extensions?.code === 'string'
      ? err.extensions.code
      : typeof err?.extensions?.classification === 'string'
        ? err.extensions.classification
        : '';
    return (
      code === 'OperationNotSupported'
      || /not implemented|subselection|subfields/i.test(msg)
    );
  });
}

export function getVerdictPresentation(verdict) {
  switch (verdict) {
    case 'Fix Released':
    case 'Released':
      return {
        label: 'Released',
        appearance: 'success',
        sectionAppearance: 'success',
      };
    case 'Partial':
      return {
        label: 'Partial',
        appearance: 'moved',
        sectionAppearance: 'warning',
      };
    case 'Not Released':
      return {
        label: 'Not Released',
        appearance: 'removed',
        sectionAppearance: 'error',
      };
    case 'Unverified':
    default:
      return {
        label: 'Unverified',
        appearance: 'moved',
        sectionAppearance: 'warning',
      };
  }
}

export function getAttestationPresentation(status) {
  switch (status) {
    case 'active':
      return { label: 'Approved and current', appearance: 'success' };
    case 'stale':
      return { label: 'Stale — re-attestation required', appearance: 'moved' };
    case 'revoked':
      return { label: 'Revoked', appearance: 'removed' };
    case 'invalid':
      return { label: 'Invalid — manual review required', appearance: 'removed' };
    case 'missing':
      return { label: 'Not approved', appearance: 'moved' };
    case 'unavailable':
    default:
      return { label: 'Unable to verify', appearance: 'moved' };
  }
}

export function extractCloudIdFromContext(context) {
  if (typeof context?.cloudId === 'string' && context.cloudId.trim()) {
    return context.cloudId.trim();
  }
  const installContext = typeof context?.installContext === 'string'
    ? context.installContext.trim()
    : '';
  const match = installContext.match(/^ari:cloud:jira:[^:]*:site\/([^/]+)$/i);
  return match ? match[1] : null;
}

export function buildJiraIssueAri(cloudId, issueId) {
  if (typeof cloudId !== 'string' || !cloudId.trim()) return null;
  if (issueId === undefined || issueId === null) return null;
  const normalizedId = String(issueId).trim();
  if (!normalizedId) return null;
  return `ari:cloud:jira:${cloudId.trim()}:issue/${normalizedId}`;
}

export function normalizeTeamworkGraphHierarchyResponse(result, customerIssueAri) {
  if (!result || typeof result !== 'object') {
    return {
      available: false,
      linkedWorkItems: [],
      unavailableReason: 'Teamwork Graph returned no response.',
    };
  }

  if (Array.isArray(result.errors) && result.errors.length > 0) {
    const firstMessage = typeof result.errors[0]?.message === 'string'
      ? result.errors[0].message
      : 'GraphQL validation or execution error.';
    return {
      available: false,
      linkedWorkItems: [],
      unavailableReason: `Teamwork Graph unavailable: ${firstMessage}`,
    };
  }

  const edges = result.data?.jiraWorkItemHierarchy?.edges;
  if (!Array.isArray(edges)) {
    return {
      available: false,
      linkedWorkItems: [],
      unavailableReason: 'Teamwork Graph returned no hierarchy data for this issue.',
    };
  }

  const byId = new Map();
  for (const edge of edges) {
    const node = edge?.node;
    if (!node || typeof node !== 'object' || typeof node.id !== 'string') continue;
    if (customerIssueAri && node.id === customerIssueAri) continue;
    if (byId.has(node.id)) continue;
    const status = typeof node.status === 'string'
      ? node.status
      : typeof node.status?.name === 'string'
        ? node.status.name
        : null;
    byId.set(node.id, {
      id: node.id,
      key: typeof node.key === 'string' ? node.key : null,
      summary: typeof node.summary === 'string' ? node.summary : null,
      status,
    });
  }

  const linkedWorkItems = Array.from(byId.values());
  return {
    available: linkedWorkItems.length > 0,
    linkedWorkItems,
    unavailableReason: linkedWorkItems.length === 0
      ? 'No linked work items were returned by Teamwork Graph.'
      : null,
  };
}

export function findCurrentIssueRecord(data, issueKey) {
  if (!issueKey) return null;
  const normalizedKey = String(issueKey).trim().toUpperCase();
  const customerIssue = (data?.customerIssues || []).find(
    (item) => String(item.key || '').toUpperCase() === normalizedKey
  );
  if (customerIssue) {
    return { isCustomerIssue: true, customerIssue, projectIssue: null };
  }
  const projectIssue = (data?.projectIssues || []).find(
    (item) => String(item.key || '').toUpperCase() === normalizedKey
  );
  return {
    isCustomerIssue: false,
    customerIssue: null,
    projectIssue: projectIssue || null,
  };
}

export function getOutstandingVerificationItems({
  issueKey,
  customerIssue,
  projectIssue,
  workflow,
  advisoryContext,
  evidenceWarning,
}) {
  const items = [];

  if (!customerIssue) {
    if (projectIssue?.designation === 'engineering-fix') {
      items.push(
        `${issueKey} is a human-confirmed engineering fix. Release verdicts and customer response drafts are managed on the linked customer-reported issue.`
      );
      return items;
    }
    items.push(
      projectIssue
        ? `${issueKey} is not yet designated as a customer-reported issue.`
        : `${issueKey} is not in the active customer-reported release evidence set.`
    );
    return items;
  }

  const fixes = Array.isArray(customerIssue.fixes) ? customerIssue.fixes : [];
  const confirmedFixes = fixes.filter((fix) => fix.confirmed === true);

  if (confirmedFixes.length === 0) {
    items.push('No linked engineering issue has been confirmed as a fix for this customer issue.');
  } else {
    for (const fix of confirmedFixes) {
      const attestation = fix.completionAttestationStatus || 'missing';
      if (attestation !== 'active') {
        items.push(`${fix.key}: completion attestation is ${attestation}.`);
      }
      const hasReleasedVersion = Array.isArray(fix.fixVersions)
        && fix.fixVersions.some((version) => version.released === true);
      if (!hasReleasedVersion) {
        items.push(`${fix.key}: no Jira Fix Version is marked Released.`);
      }
    }
  }

  items.push('Production deployment and customer environment rollout are not verified by Jira Fix Version status.');

  if (evidenceWarning) {
    items.push(evidenceWarning);
  } else if (!workflow) {
    if (customerIssue.verdict === 'Fix Released') {
      items.push('Callback workflow record has not been created yet.');
    }
  } else if (workflow.lifecycleStage === 'Ready') {
    items.push('Customer response draft has not been prepared yet.');
  } else if (workflow.lifecycleStage === 'Draft prepared') {
    items.push('Customer response draft requires human approval before contact.');
  }

  if (advisoryContext && !advisoryContext.available && advisoryContext.unavailableReason) {
    items.push(`Advisory Teamwork Graph: ${advisoryContext.unavailableReason}`);
  }

  return items;
}

export function partitionProjectOverviewIssues(data) {
  const issues = Array.isArray(data?.customerIssues) ? data.customerIssues : [];
  const readyIssues = issues.filter(
    (issue) => issue.verdict === 'Fix Released'
      && issue.callbackEligibility?.readinessState === 'eligible'
  );
  const notReadyIssues = issues.filter(
    (issue) => !(issue.verdict === 'Fix Released'
      && issue.callbackEligibility?.readinessState === 'eligible')
  );
  return { readyIssues, notReadyIssues };
}

export function buildCustomerDraftSuggestion({
  verdict,
  customerIssue,
  releasedVersions = [],
  confirmedFixes = [],
}) {
  const normalizedVerdict = verdict === 'Fix Released' ? 'Released' : verdict;
  const issueDescription = customerIssue?.summary
    ? `your reported issue, "${customerIssue.summary}"`
    : `your reported issue ${customerIssue?.key || ''}`.trim();
  const versions = releasedVersions.length
    ? releasedVersions.join(', ')
    : 'the currently verified released Jira Fix Version(s)';
  const statuses = new Set(
    (Array.isArray(confirmedFixes) ? confirmedFixes : []).map(
      (fix) => fix.completionAttestationStatus
    )
  );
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

  switch (normalizedVerdict) {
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
