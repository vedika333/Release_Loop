import { Queue } from '@forge/events';
import { migrationRunner } from '@forge/sql';

const migrationQueue = new Queue({ key: 'rl-sql-migrations' });

const createEvidenceStateTable = `
  CREATE TABLE IF NOT EXISTS release_loop_evidence_state (
    project_key VARCHAR(255) NOT NULL,
    customer_issue_id VARCHAR(255) NOT NULL,
    fix_issue_id VARCHAR(255) NOT NULL,
    schema_version INT NOT NULL,
    confirmed BOOLEAN NOT NULL,
    confirmation_epoch_id CHAR(36) NOT NULL,
    completion_epoch_id CHAR(36) NOT NULL,
    completion_approval_event_id CHAR(36) NULL,
    completion_approval_event_key VARCHAR(768) NULL,
    latest_event_key VARCHAR(768) NULL,
    state_version INT NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    legacy_seeded BOOLEAN NOT NULL,
    PRIMARY KEY (project_key, customer_issue_id, fix_issue_id)
  )
`;

const createCallbackTable = `
  CREATE TABLE IF NOT EXISTS release_loop_callbacks (
    project_key VARCHAR(255) NOT NULL,
    customer_issue_id VARCHAR(255) NOT NULL,
    lifecycle_stage VARCHAR(32) NOT NULL,
    readiness_state VARCHAR(16) NOT NULL,
    readiness_reason TEXT NOT NULL,
    evidence_fingerprint CHAR(64) NOT NULL,
    verdict VARCHAR(32) NOT NULL,
    draft_revision INT NOT NULL DEFAULT 0,
    priority_rank INT NOT NULL,
    priority_reason TEXT NOT NULL,
    created_actor VARCHAR(255) NOT NULL,
    created_at_ms BIGINT NOT NULL,
    updated_actor VARCHAR(255) NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    state_version BIGINT NOT NULL DEFAULT 0,
    latest_audit_event_key VARCHAR(768) NOT NULL,
    PRIMARY KEY (project_key, customer_issue_id),
    KEY idx_release_loop_callbacks_queue (
      project_key,
      readiness_state,
      priority_rank,
      created_at_ms,
      customer_issue_id
    )
  )
`;

const addCallbackWorkflowColumns = `
  ALTER TABLE release_loop_callbacks
    ADD COLUMN draft_content TEXT NULL,
    ADD COLUMN approved_draft_revision INT NULL,
    ADD COLUMN approved_evidence_fingerprint CHAR(64) NULL,
    ADD COLUMN approved_draft_fingerprint CHAR(64) NULL,
    ADD COLUMN approval_actor VARCHAR(255) NULL,
    ADD COLUMN approval_at_ms BIGINT NULL
`;

const evidenceMigrations = migrationRunner.enqueue(
  'v1-create-release-loop-evidence-state',
  createEvidenceStateTable
).enqueue(
  'v2-create-release-loop-callbacks',
  createCallbackTable
).enqueue(
  'v3-add-callback-workflow-fields',
  addCallbackWorkflowColumns
);

export async function enqueueEvidenceSchemaMigration() {
  await migrationQueue.push({ body: {} });
}

export async function runEvidenceSchemaMigration() {
  await evidenceMigrations.run();
}
