# Callback data contract (Milestone 1.3A)

The callback record is keyed by `(project_key, customer_issue_id)`. This is
the identity of one callback for a designated customer issue in a project.
The composite primary key prevents duplicate records for that identity.

## Lifecycle and readiness

`lifecycle_stage` is a workflow position and is constrained to:

1. `Ready`
2. `Draft prepared`
3. `Approved`
4. `Contacted`
5. `Customer resolved`

`readiness_state` is independent of lifecycle stage and is constrained to
`eligible`, `ineligible`, or `unverified`. A stage value alone must not be used
to infer current eligibility. `readiness_reason` is required so each saved
readiness state has an explanation. The release `verdict` stores the current
canonical value from `calculateVerdict`: `Fix Released`, `Partial`,
`Unverified`, or `Not Released`.

The JavaScript contract validates allowed stage/readiness/verdict values,
non-empty reasons and actors, key lengths, a 64-character hexadecimal
fingerprint, non-negative revisions/timestamps/versions, positive one-based
priority ranks, and the requirement that stages after `Ready` have a positive
draft revision. SQL retains `NOT NULL` and defaults but does not rely on
`CHECK` constraints. Transition authorization and transition ordering are
deferred to the callback service milestone.

## Stored fields

| Column | Meaning |
| --- | --- |
| `project_key`, `customer_issue_id` | Project/customer issue identity |
| `lifecycle_stage` | Current workflow position |
| `readiness_state`, `readiness_reason` | Current eligibility and explanation |
| `evidence_fingerprint`, `verdict` | Evidence snapshot identity and verdict |
| `draft_revision` | Monotonic draft revision; starts at zero |
| `priority_rank`, `priority_reason` | One-based rank and human-readable reason |
| `created_actor`, `created_at_ms` | Creator and UTC epoch-millisecond timestamp |
| `updated_actor`, `updated_at_ms` | Last updater and UTC epoch-millisecond timestamp |
| `state_version` | Non-negative optimistic-concurrency version |
| `latest_audit_event_key` | Pointer to the latest append-only KVS audit event |

The queue index starts with project and readiness state, then priority and
creation time, to support project-scoped queue reads. The audit pointer is not
a foreign key: audit events remain in KVS, and the callback row only points to
the committed event.

## Eligibility and priority decisions (Milestone 1.3B)

- Eligibility consumes the verdict produced by the existing evidence engine;
  it does not calculate release verdicts independently. Only a designated
  customer issue whose current Jira project/key relationship is verified and
  whose verdict is `Fix Released` can be `eligible`. `Partial` and
  `Not Released` are `ineligible`; `Unverified`, missing relationship fields,
  and unrecognized verdicts are `unverified`.
- Eligibility is returned independently of callback lifecycle stage. The
  project-scoped `callbackQueue` contains eligible cases only.
- Queue order is one-based and follows Jira's configured priority order,
  followed by oldest creation timestamp, then issue key. The Jira search query
  applies those three sort keys, and its result order is retained for callback
  ranking. Missing priorities sort after issues with a priority; missing or
  invalid creation timestamps sort after valid timestamps before the key
  tie-breaker. If a candidate has no Jira search position, the deterministic
  fallback orders the standard priority names `Highest`, `Blocker`, `Critical`,
  `High`, `Major`, `Medium`, `Normal`, `Minor`, `Low`, `Trivial`, `Lowest`;
  other named priorities sort alphabetically after these and missing priority
  sorts last.
- Missing priority does not invalidate release evidence, but it never outranks
  an issue with a known priority. Jira issue search requests priority,
  creation timestamp, and project fields; a failed Jira/evidence request
  returns an error or an `unverified` verdict and cannot make a callback
  eligible.

## Assumptions and deferred decisions

- The project key and Jira issue ID form the stable record identity, matching
  the existing evidence-state keying convention. A Jira project-key rename
  policy is not defined here.
- Fingerprints are 64-character SHA-256 hex values. Which evidence fields are
  canonicalized and hashed remains for the callback service milestone.
- This migration stores draft revision metadata, not draft text. Draft content
  storage and retention must be decided before implementing draft preparation.
- Actor columns accept an actor identifier. The representation of an
  automated invalidation actor versus a human Forge account ID remains to be
  finalized with the audit-event contract.
- `latest_audit_event_key` is required: callback creation must create and
  persist its initial audit event before making a callback row visible.
- The migration is additive. It does not alter the evidence table, its
  migration ID, existing KVS namespaces, or existing evidence records.
