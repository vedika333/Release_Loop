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
      if (!linkedKey) continue;
      const previousLink = links.get(linkedKey);
      if (!previousLink) {
        links.set(linkedKey, link);
        continue;
      }

      const direction = previousLink.inwardIssue ? 'inwardIssue' : 'outwardIssue';
      const previousLinked = previousLink[direction];
      const nextLinked = link.inwardIssue || link.outwardIssue;
      const previousFields = previousLinked.fields || {};
      const nextFields = nextLinked.fields || {};
      links.set(linkedKey, {
        ...previousLink,
        [direction]: {
          ...previousLinked,
          ...nextLinked,
          fields: {
            ...previousFields,
            ...nextFields,
            status: {
              ...(previousFields.status || {}),
              ...(nextFields.status || {}),
            },
          },
        },
      });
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

export function getLinkedIssues(issue) {
  const linkedByKey = new Map();
  for (const link of issue.fields?.issuelinks || []) {
    const linked = link.inwardIssue || link.outwardIssue;
    if (!linked?.key) continue;
    const linkedFields = linked.fields || {};
    const statusName = linkedFields.status?.name || null;
    const existing = linkedByKey.get(linked.key);
    if (existing) {
      if (!existing.statusName && statusName) existing.statusName = statusName;
      if (!existing.summary && linkedFields.summary) {
        existing.summary = linkedFields.summary;
      }
      continue;
    }
    linkedByKey.set(linked.key, {
      key: linked.key,
      linkType: link.type?.name || 'Unknown link type',
      summary: linkedFields.summary || null,
      statusName,
    });
  }
  return Array.from(linkedByKey.values());
}

export function filterCustomerIssues(issues, designatedIssueIds) {
  const designatedIds = new Set(
    (designatedIssueIds || []).map((id) => String(id))
  );
  return issues.filter((issue) =>
    designatedIds.has(String(issue.id ?? ''))
  );
}

function describePendingFix(fix, requireCompletionAttestation) {
  if (fix.error) return `${fix.key}: required Jira evidence could not be accessed.`;

  if (requireCompletionAttestation) {
    const attestationStatus = fix.completionAttestationStatus || 'missing';
    if (attestationStatus === 'missing') {
      return `${fix.key}: no active Release Loop completion attestation exists.`;
    }
    if (attestationStatus === 'revoked') {
      return `${fix.key}: its Release Loop completion attestation was revoked.`;
    }
    if (attestationStatus === 'stale') {
      return `${fix.key}: Jira issue data changed after approval; completion must be re-attested.`;
    }
    if (attestationStatus === 'invalid') {
      return `${fix.key}: its Release Loop completion attestation is invalid.`;
    }
    if (attestationStatus === 'unavailable') {
      return `${fix.key}: Release Loop completion evidence could not be accessed.`;
    }
    if (attestationStatus !== 'active') {
      return `${fix.key}: its Release Loop completion attestation could not be verified.`;
    }
  }

  const resolution = fix.resolution?.trim();
  const resolutionIsUnset = !resolution ||
    ['not set', 'unresolved', 'none'].includes(resolution.toLowerCase());
  if (resolutionIsUnset && !requireCompletionAttestation) {
    return `${fix.key}: Resolution is not set; a Done status alone is not sufficient successful-completion evidence.`;
  }
  const normalizedResolution = resolution?.toLowerCase();
  if (!resolutionIsUnset && !SUCCESSFUL_RESOLUTIONS.has(normalizedResolution)) {
    return `${fix.key}: resolution "${resolution}" does not confirm a successful fix.`;
  }
  if (fix.statusCategory !== 'done') {
    return `${fix.key}: status is ${fix.status || 'unknown'}; it is not in the Done status category.`;
  }
  if (!(fix.fixVersions || []).some((version) => version.released === true)) {
    return `${fix.key}: no Fix Version is marked Released.`;
  }
  return null;
}

export function calculateVerdict(
  confirmedFixes,
  { requireCompletionAttestation = false } = {}
) {
  if (confirmedFixes.length === 0) {
    return {
      verdict: 'Unverified',
      reason: 'No linked engineering issue has been explicitly confirmed as an actual fix.',
    };
  }

  const inaccessible = confirmedFixes.filter((fix) =>
    fix.error ||
    (
      requireCompletionAttestation &&
      fix.completionAttestationStatus === 'unavailable'
    )
  );
  if (inaccessible.length > 0) {
    return {
      verdict: 'Unverified',
      reason: `Required evidence could not be accessed for confirmed fix${inaccessible.length === 1 ? '' : 'es'}: ${inaccessible.map((fix) => fix.key).join(', ')}.`,
    };
  }

  const releasedFixes = confirmedFixes.filter((fix) =>
    fix.statusCategory === 'done' &&
    (
      requireCompletionAttestation
        ? (
          fix.completionAttestationStatus === 'active' &&
          (
            !fix.resolution?.trim() ||
            ['not set', 'unresolved', 'none'].includes(fix.resolution.trim().toLowerCase()) ||
            SUCCESSFUL_RESOLUTIONS.has(fix.resolution.trim().toLowerCase())
          )
        )
        : SUCCESSFUL_RESOLUTIONS.has(fix.resolution?.trim().toLowerCase())
    ) &&
    (fix.fixVersions || []).some((version) => version.released === true)
  );
  const pendingReasons = confirmedFixes
    .map((fix) => describePendingFix(fix, requireCompletionAttestation))
    .filter(Boolean);

  if (releasedFixes.length === confirmedFixes.length) {
    return {
      verdict: 'Fix Released',
      reason: requireCompletionAttestation
        ? 'Every confirmed fix has an active Release Loop completion attestation, is in the Done status category, and has at least one Fix Version marked Released. This does not assert that Jira Resolution is set.'
        : 'Every confirmed fix has a successful Jira Resolution, is in the Done status category, and has at least one Fix Version marked Released.',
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

  if (
    requireCompletionAttestation &&
    confirmedFixes.some((fix) =>
      ['missing', 'stale', 'invalid'].includes(
        fix.completionAttestationStatus || 'missing'
      )
    )
  ) {
    return {
      verdict: 'Unverified',
      reason: pendingReasons.join(' '),
    };
  }

  return {
    verdict: 'Not Released',
    reason: `No confirmed fix is both successfully complete and included in a released Fix Version. ${pendingReasons.join(' ')}`,
  };
}
