const SUCCESSFUL_RESOLUTIONS = new Set([
  'fixed',
  'done',
  'completed',
  'resolved',
  'implemented',
]);

export function deduplicateSearchIssues(issues) {
  const unique = new Map();

  for (const issue of issues) {
    const existing = unique.get(issue.key);
    if (!existing) {
      unique.set(issue.key, issue);
      continue;
    }

    const links = new Map();
    for (const link of [
      ...(existing.fields?.issuelinks || []),
      ...(issue.fields?.issuelinks || []),
    ]) {
      const linkedKey = link.inwardIssue?.key || link.outwardIssue?.key;
      if (linkedKey && !links.has(linkedKey)) links.set(linkedKey, link);
    }
    unique.set(issue.key, {
      ...existing,
      ...issue,
      fields: {
        ...existing.fields,
        ...issue.fields,
        issuelinks: Array.from(links.values()),
      },
    });
  }

  return Array.from(unique.values());
}

function describePendingFix(fix) {
  if (fix.error) return `${fix.key}: required Jira evidence could not be accessed.`;

  const resolution = fix.resolution?.trim();
  const normalizedResolution = resolution?.toLowerCase();
  if (!SUCCESSFUL_RESOLUTIONS.has(normalizedResolution)) {
    return `${fix.key}: resolution is ${resolution || 'not set'} and does not confirm a successful fix.`;
  }
  if (fix.statusCategory !== 'done') {
    return `${fix.key}: status is ${fix.status || 'unknown'}; it is not in the Done status category.`;
  }
  if (!(fix.fixVersions || []).some((version) => version.released === true)) {
    return `${fix.key}: no Fix Version is marked Released.`;
  }
  return null;
}

export function calculateVerdict(confirmedFixes) {
  if (confirmedFixes.length === 0) {
    return {
      verdict: 'Unverified',
      reason: 'No linked engineering issue has been explicitly confirmed as an actual fix.',
    };
  }

  const inaccessible = confirmedFixes.filter((fix) => fix.error);
  if (inaccessible.length > 0) {
    return {
      verdict: 'Unverified',
      reason: `Required evidence could not be accessed for confirmed fix${inaccessible.length === 1 ? '' : 'es'}: ${inaccessible.map((fix) => fix.key).join(', ')}.`,
    };
  }

  const releasedFixes = confirmedFixes.filter((fix) =>
    fix.statusCategory === 'done' &&
    SUCCESSFUL_RESOLUTIONS.has(fix.resolution?.trim().toLowerCase()) &&
    (fix.fixVersions || []).some((version) => version.released === true)
  );
  const pendingReasons = confirmedFixes
    .map(describePendingFix)
    .filter(Boolean);

  if (releasedFixes.length === confirmedFixes.length) {
    return {
      verdict: 'Fix Released',
      reason: 'Every confirmed fix has a successful resolution, is in the Done status category, and has at least one Fix Version marked Released.',
      releasedVersions: Array.from(new Set(
        releasedFixes.flatMap((fix) =>
          fix.fixVersions
            .filter((version) => version.released === true)
            .map((version) => version.name)
        )
      )),
    };
  }

  if (releasedFixes.length > 0) {
    return {
      verdict: 'Partial',
      reason: `Released fixes: ${releasedFixes.map((fix) => fix.key).join(', ')}. Pending evidence: ${pendingReasons.join(' ')}`,
    };
  }

  return {
    verdict: 'Not Released',
    reason: `No confirmed fix is both successfully complete and included in a released Fix Version. ${pendingReasons.join(' ')}`,
  };
}
