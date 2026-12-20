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

const evidenceMigrations = migrationRunner.enqueue(
  'v1-create-release-loop-evidence-state',
  createEvidenceStateTable
);

export async function enqueueEvidenceSchemaMigration() {
  await migrationQueue.push({ body: {} });
}

export async function runEvidenceSchemaMigration() {
  await evidenceMigrations.run();
}
