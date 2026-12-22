const STANDARD_PRIORITY_ORDER = Object.freeze([
  'highest',
  'blocker',
  'critical',
  'high',
  'major',
  'medium',
  'normal',
  'minor',
  'low',
  'trivial',
  'lowest',
]);

const STANDARD_PRIORITY_RANK = new Map(
  STANDARD_PRIORITY_ORDER.map((priority, index) => [priority, index])
);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function getPriority(issue) {
  const priority = issue?.priority ?? issue?.fields?.priority?.name;
  return isNonEmptyString(priority) ? priority.trim() : null;
}

function getPrioritySortKey(issue) {
  const priority = getPriority(issue);
  if (!priority) return { category: 2, rank: 0, name: '' };

  const normalized = priority.toLowerCase();
  if (STANDARD_PRIORITY_RANK.has(normalized)) {
    return {
      category: 0,
      rank: STANDARD_PRIORITY_RANK.get(normalized),
      name: normalized,
    };
  }

  return { category: 1, rank: 0, name: normalized };
}

function getCreationTime(issue) {
  const value = issue?.createdAt ?? issue?.created ?? issue?.fields?.created;
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : timestamp;
}

function compareIssuesByPriorityAndAge(left, right) {
  const leftPriorityName = getPriority(left);
  const rightPriorityName = getPriority(right);
  if (Boolean(leftPriorityName) !== Boolean(rightPriorityName)) {
    return leftPriorityName ? -1 : 1;
  }

  if (
    Number.isInteger(left?.jiraSearchOrder) &&
    Number.isInteger(right?.jiraSearchOrder) &&
    left.jiraSearchOrder !== right.jiraSearchOrder
  ) {
    return left.jiraSearchOrder - right.jiraSearchOrder;
  }

  const leftPriority = getPrioritySortKey(left);
  const rightPriority = getPrioritySortKey(right);
  if (leftPriority.category !== rightPriority.category) {
    return leftPriority.category - rightPriority.category;
  }
  if (leftPriority.rank !== rightPriority.rank) {
    return leftPriority.rank - rightPriority.rank;
  }
  const priorityNameOrder = compareText(leftPriority.name, rightPriority.name);
  if (priorityNameOrder !== 0) return priorityNameOrder;

  const leftCreated = getCreationTime(left);
  const rightCreated = getCreationTime(right);
  if (leftCreated !== rightCreated) {
    if (leftCreated === null) return 1;
    if (rightCreated === null) return -1;
    return leftCreated - rightCreated;
  }

  return compareText(
    typeof left?.key === 'string' ? left.key : '',
    typeof right?.key === 'string' ? right.key : ''
  );
}

export function assessCallbackEligibility({
  verdict,
  customerRelationship = 'unverified',
}) {
  if (customerRelationship === 'invalid') {
    return {
      readinessState: 'ineligible',
      readinessReason: 'The Jira issue is not a valid designated customer issue in this project.',
    };
  }

  if (customerRelationship !== 'verified') {
    return {
      readinessState: 'unverified',
      readinessReason: 'The designated customer relationship could not be verified from current Jira issue fields.',
    };
  }

  if (verdict?.verdict === 'Unverified') {
    return {
      readinessState: 'unverified',
      readinessReason: `Current release evidence is unverified. ${verdict.reason}`,
    };
  }

  if (verdict?.verdict === 'Partial') {
    return {
      readinessState: 'ineligible',
      readinessReason: `Not callback-ready because the release verdict is Partial. ${verdict.reason}`,
    };
  }

  if (verdict?.verdict === 'Not Released') {
    return {
      readinessState: 'ineligible',
      readinessReason: `Not callback-ready because the release verdict is Not Released. ${verdict.reason}`,
    };
  }

  if (verdict?.verdict === 'Fix Released' && isNonEmptyString(verdict.reason)) {
    return {
      readinessState: 'eligible',
      readinessReason: `The designated customer issue and its confirmed fix relationship are current, and the evidence engine verified every confirmed fix as fully released. ${verdict.reason}`,
    };
  }

  return {
    readinessState: 'unverified',
    readinessReason: 'Callback readiness could not be established from a recognized release verdict.',
  };
}

export function prioritizeCallbackIssues(issues) {
  return issues
    .filter((issue) =>
      issue?.callbackEligibility?.readinessState === 'eligible'
    )
    .slice()
    .sort(compareIssuesByPriorityAndAge)
    .map((issue, index) => {
      const priority = getPriority(issue);
      const priorityReason = priority
        ? STANDARD_PRIORITY_RANK.has(priority.toLowerCase())
          ? `Jira priority "${priority}" is ordered by the standard priority scale.`
          : `Jira priority "${priority}" is not a standard tier and is ordered alphabetically after standard priorities.`
        : 'Jira priority is missing; this issue is ordered after issues with a priority.';

      return {
        id: issue.id,
        key: issue.key,
        summary: issue.summary,
        readinessState: issue.callbackEligibility.readinessState,
        readinessReason: issue.callbackEligibility.readinessReason,
        verdict: issue.verdict,
        priority,
        createdAt: issue.createdAt ?? issue.created ?? null,
        priorityRank: index + 1,
        priorityReason,
      };
    });
}
