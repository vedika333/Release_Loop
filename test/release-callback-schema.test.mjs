import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const migrations = [];
let migrationRunCount = 0;

const migrationRunner = {
  enqueue(name, statement) {
    migrations.push({ name, statement });
    return this;
  },
  async run() {
    migrationRunCount += 1;
    return migrations.map(({ name }) => name);
  },
};

class Queue {
  constructor(options) {
    this.options = options;
  }

  async push() {}
}

mock.module('@forge/sql', { exports: { migrationRunner } });
mock.module('@forge/events', { exports: { Queue } });

const { runEvidenceSchemaMigration } = await import(
  '../src/release-evidence-schema.js'
);

const normalizeSql = (statement) => statement.replace(/\s+/g, ' ').trim();

const evidenceMigrationSql = `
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

test('keeps the existing evidence migration and adds a separately versioned callback migration', () => {
  assert.equal(migrations.length, 3);
  assert.equal(migrations[0].name, 'v1-create-release-loop-evidence-state');
  assert.equal(
    normalizeSql(migrations[0].statement),
    normalizeSql(evidenceMigrationSql)
  );
  assert.equal(migrations[1].name, 'v2-create-release-loop-callbacks');
  assert.match(
    normalizeSql(migrations[1].statement),
    /^CREATE TABLE IF NOT EXISTS release_loop_callbacks /
  );
  assert.doesNotMatch(migrations[1].statement, /release_loop_evidence_state/);
  assert.doesNotMatch(migrations[1].statement, /\b(?:ALTER|DROP|DELETE)\b/i);
  assert.equal(migrations[2].name, 'v3-add-callback-workflow-fields');
  assert.match(
    normalizeSql(migrations[2].statement),
    /^ALTER TABLE release_loop_callbacks /
  );
});

test('callback migration keeps required fields, defaults, identity, and queue index without CHECK constraints', () => {
  const { statement } = migrations[1];

  assert.match(statement, /PRIMARY KEY \(project_key, customer_issue_id\)/);
  assert.match(statement, /KEY idx_release_loop_callbacks_queue/);
  assert.doesNotMatch(statement, /\bCHECK\b/i);
  for (const column of [
    'project_key VARCHAR(255) NOT NULL',
    'customer_issue_id VARCHAR(255) NOT NULL',
    'lifecycle_stage VARCHAR(32) NOT NULL',
    'readiness_state VARCHAR(16) NOT NULL',
    'readiness_reason TEXT NOT NULL',
    'evidence_fingerprint CHAR(64) NOT NULL',
    'verdict VARCHAR(32) NOT NULL',
    'draft_revision INT NOT NULL DEFAULT 0',
    'priority_rank INT NOT NULL',
    'priority_reason TEXT NOT NULL',
    'created_actor VARCHAR(255) NOT NULL',
    'created_at_ms BIGINT NOT NULL',
    'updated_actor VARCHAR(255) NOT NULL',
    'updated_at_ms BIGINT NOT NULL',
    'state_version BIGINT NOT NULL DEFAULT 0',
    'latest_audit_event_key VARCHAR(768) NOT NULL',
  ]) {
    assert.ok(statement.includes(column), `missing callback field ${column}`);
  }
});

test('runs the existing migration chain, including the additive callback migration', async () => {
  await runEvidenceSchemaMigration();
  assert.equal(migrationRunCount, 1);
});

test('adds only draft and approval binding columns in the workflow migration', () => {
  const { statement } = migrations[2];
  for (const column of [
    'draft_content TEXT NULL',
    'approved_draft_revision INT NULL',
    'approved_evidence_fingerprint CHAR(64) NULL',
    'approved_draft_fingerprint CHAR(64) NULL',
    'approval_actor VARCHAR(255) NULL',
    'approval_at_ms BIGINT NULL',
  ]) {
    assert.ok(statement.includes(column), `missing callback workflow field ${column}`);
  }
  assert.doesNotMatch(statement, /\b(?:DROP|DELETE)\b/i);
});
