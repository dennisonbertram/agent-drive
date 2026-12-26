import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSequence,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { KeyMode, MountHealth, SandboxStatus } from '../sandboxes/provider';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

export const accounts = pgTable(
  'accounts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    name: text('name').notNull(),
    externalClerkUserId: text('external_clerk_user_id'),
    // Accounts provisioned by a trusted partner server (POST /api/partner/accounts) have no Clerk
    // user; they are keyed on the partner's name and its own opaque user id instead.
    externalPartner: text('external_partner'),
    externalPartnerUserId: text('external_partner_user_id'),
    // The drive the partner provisioned and may use. No foreign key on purpose: drive purges must
    // not have to lock the account row. A missing or deleting drive means it was deleted.
    partnerDriveId: uuid('partner_drive_id'),
    deletingAt: timestamp('deleting_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('accounts_external_clerk_user_id_unique')
      .on(table.externalClerkUserId)
      .where(sql`${table.externalClerkUserId} IS NOT NULL`),
    uniqueIndex('accounts_external_partner_user_unique')
      .on(table.externalPartner, table.externalPartnerUserId)
      .where(sql`${table.externalPartner} IS NOT NULL`),
    check(
      'accounts_external_partner_pair_check',
      sql`(${table.externalPartner} IS NULL) = (${table.externalPartnerUserId} IS NULL)`,
    ),
  ],
);

export const agents = pgTable(
  'agents',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('agents_account_name_unique').on(table.accountId, table.name),
    uniqueIndex('agents_id_account_id_unique').on(table.id, table.accountId),
  ],
);

export const machines = pgTable(
  'machines',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('machines_account_agent_name_unique').on(
      table.accountId,
      table.agentId,
      table.name,
    ),
    uniqueIndex('machines_id_account_agent_unique').on(table.id, table.accountId, table.agentId),
  ],
);

export const drives = pgTable(
  'drives',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    quotaBytes: bigint('quota_bytes', { mode: 'number' })
      .notNull()
      .default(Number.MAX_SAFE_INTEGER),
    agentOnly: boolean('agent_only').notNull().default(false),
    deletingAt: timestamp('deleting_at', { withTimezone: true, mode: 'date' }),
    keyBackupAt: timestamp('key_backup_at', { withTimezone: true, mode: 'date' }),
    keyBackupMethod: text('key_backup_method'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('drives_account_name_unique').on(table.accountId, table.name),
    uniqueIndex('drives_id_account_id_unique').on(table.id, table.accountId),
    check('drives_quota_bytes_positive', sql`${table.quotaBytes} > 0`),
  ],
);

export const accountKeys = pgTable(
  'account_keys',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .unique()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    format: smallint('format').notNull(),
    publicKey: text('public_key').notNull(),
    wrappedPrivateKey: text('wrapped_private_key').notNull(),
    wrapGeneration: integer('wrap_generation').notNull().default(1),
    kdfName: text('kdf_name').notNull(),
    kdfIterations: integer('kdf_iterations').notNull(),
    kdfSalt: text('kdf_salt').notNull(),
    // Optional passkey (WebAuthn PRF) wrap of the private key: opaque base64url parts checked by
    // the API on enrollment; written once, dropped with the record, kept across passphrase changes.
    passkeyWrap: jsonb('passkey_wrap').$type<{
      credentialId: string;
      iv: string;
      ciphertext: string;
    }>(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    unique('account_keys_id_account_id_unique').on(table.id, table.accountId),
    check('account_keys_format_check', sql`${table.format} = 1`),
    check('account_keys_wrap_generation_check', sql`${table.wrapGeneration} >= 1`),
    check('account_keys_kdf_name_check', sql`${table.kdfName} = 'PBKDF2-SHA256'`),
    check(
      'account_keys_kdf_iterations_check',
      sql`${table.kdfIterations} BETWEEN 600000 AND 2000000`,
    ),
  ],
);

// Slot revisions come from one sequence, so a deleted-then-recreated slot never repeats an old
// revision and a stale expectedRevision from another tab cannot match the new slot.
export const accountKeySlotRevisions = pgSequence('account_key_slot_revision_seq');

export const accountKeySlots = pgTable(
  'account_key_slots',
  {
    driveId: uuid('drive_id').primaryKey(),
    accountId: uuid('account_id').notNull(),
    accountKeyId: uuid('account_key_id').notNull(),
    format: smallint('format').notNull(),
    sealed: jsonb('sealed').$type<{ epk: string; iv: string; ct: string }>().notNull(),
    revision: bigint('revision', { mode: 'number' })
      .notNull()
      .default(sql`nextval('account_key_slot_revision_seq')`),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'account_key_slots_drive_account_fk',
      columns: [table.driveId, table.accountId],
      foreignColumns: [drives.id, drives.accountId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'account_key_slots_key_account_fk',
      columns: [table.accountKeyId, table.accountId],
      foreignColumns: [accountKeys.id, accountKeys.accountId],
    }).onDelete('cascade'),
    index('account_key_slots_account_key_idx').on(table.accountKeyId),
    check('account_key_slots_format_check', sql`${table.format} = 1`),
    check('account_key_slots_revision_check', sql`${table.revision} >= 1`),
  ],
);

export const driveTraceInboxes = pgTable(
  'drive_trace_inboxes',
  {
    driveId: uuid('drive_id').primaryKey(),
    accountId: uuid('account_id').notNull(),
    keyId: uuid('key_id').notNull(),
    publicKey: text('public_key').notNull(),
    wrappedPrivateKey: text('wrapped_private_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'drive_trace_inboxes_drive_account_fk',
      columns: [table.driveId, table.accountId],
      foreignColumns: [drives.id, drives.accountId],
    }).onDelete('cascade'),
  ],
);

// Short-lived, actor-bound challenges prove possession of the inbox private key before enrollment
// or token rotation. Rows are consumed atomically by deleting the exact challenge in the write tx.
export const driveTraceInboxChallenges = pgTable(
  'drive_trace_inbox_challenges',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    driveId: uuid('drive_id')
      .notNull()
      .references(() => drives.id, { onDelete: 'cascade' }),
    actorUserId: text('actor_user_id').notNull(),
    action: text('action').notNull(),
    inboxRecordHash: text('inbox_record_hash').notNull(),
    challengeHash: text('challenge_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('drive_trace_inbox_challenges_actor_action_unique').on(
      table.driveId,
      table.actorUserId,
      table.action,
    ),
    index('drive_trace_inbox_challenges_expiry_idx').on(table.expiresAt),
    check(
      'drive_trace_inbox_challenges_action_check',
      sql`${table.action} IN ('enroll', 'issue-token')`,
    ),
  ],
);

export const driveWebhookTokens = pgTable(
  'drive_webhook_tokens',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    driveId: uuid('drive_id').notNull(),
    accountId: uuid('account_id').notNull(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'restrict' }),
    tokenHash: text('token_hash').notNull(),
    // The exact trace-inbox record this token was issued against (key_id and a digest of
    // key_id:public_key:wrapped_private_key). NULL on tokens issued before the binding existed;
    // those keep their drive-scoped behavior.
    inboxKeyId: uuid('inbox_key_id'),
    inboxRecordHash: text('inbox_record_hash'),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'drive_webhook_tokens_drive_account_fk',
      columns: [table.driveId, table.accountId],
      foreignColumns: [drives.id, drives.accountId],
    }).onDelete('cascade'),
    uniqueIndex('drive_webhook_tokens_token_hash_unique').on(table.tokenHash),
    uniqueIndex('drive_webhook_tokens_active_drive_unique')
      .on(table.driveId)
      .where(sql`${table.revokedAt} IS NULL`),
  ],
);

export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    // Set on keys a partner minted (POST /api/partner/accounts). Partner revoke and the partner
    // key cap touch only these, never keys the account owner made in the console.
    partner: text('partner'),
    issuedByAgentId: uuid('issued_by_agent_id').references(() => agents.id, {
      onDelete: 'set null',
    }),
    tokenHash: text('token_hash').notNull(),
    // Set on access tokens issued by the remote MCP OAuth flow (docs/remote-mcp.md). Only these
    // keys are accepted at /mcp; set null if the client row ever goes, which locks the key out.
    oauthClientId: uuid('oauth_client_id').references((): AnyPgColumn => oauthClients.id, {
      onDelete: 'set null',
    }),
    // Remote MCP: the drive key wrapped under the server secret and this key's own token (docs/
    // crypto.md). A trigger (migration 0035) clears it when the key is revoked or loses its drive.
    mcpWrapped: text('mcp_wrapped'),
    driveIds: uuid('drive_ids')
      .array()
      .notNull()
      .default(sql`ARRAY[]::uuid[]`),
    scopes: text('scopes').array().notNull(),
    writePaths: text('write_paths')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('api_keys_token_hash_unique').on(table.tokenHash),
    index('api_keys_account_idx').on(table.accountId),
    check(
      'api_keys_scopes_check',
      sql`${table.scopes} <@ ARRAY['read', 'write', 'delete', 'share', 'manage', 'delegate']::text[]`,
    ),
  ],
);

export const files = pgTable(
  'files',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    driveId: uuid('drive_id')
      .notNull()
      .references(() => drives.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    currentVersionId: uuid('current_version_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('files_drive_path_unique').on(table.driveId, table.path),
    index('files_drive_deleted_path_idx').on(table.driveId, table.deletedAt, table.path),
    // Folder listings (list?delimiter=/). Optional: queries work without it.
    index('files_drive_live_path_prefix_idx')
      .on(table.driveId, sql`${table.path} text_pattern_ops`)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

export const driveDirectories = pgTable(
  'drive_directories',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    driveId: uuid('drive_id')
      .notNull()
      .references(() => drives.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('drive_directories_drive_path_unique').on(table.driveId, table.path),
    index('drive_directories_drive_path_prefix_idx').on(
      table.driveId,
      sql`${table.path} text_pattern_ops`,
    ),
    check(
      'drive_directories_canonical_path_check',
      sql`char_length(${table.path}) BETWEEN 2 AND 1024
        AND ${table.path} LIKE '/%'
        AND right(${table.path}, 1) <> '/'
        AND position('//' IN ${table.path}) = 0
        AND position(chr(92) IN ${table.path}) = 0
        AND ${table.path} !~ '(^|/)([.]|[.][.])(/|$)'`,
    ),
  ],
);

export const versions = pgTable(
  'versions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    fileId: uuid('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    driveId: uuid('drive_id')
      .notNull()
      .references(() => drives.id, { onDelete: 'cascade' }),
    objectKey: text('object_key').notNull(),
    ciphertextSize: bigint('ciphertext_size', { mode: 'number' }).notNull(),
    wrappedKey: text('wrapped_key').notNull(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'restrict' }),
    machineId: uuid('machine_id').references(() => machines.id, { onDelete: 'set null' }),
    userId: text('user_id'),
    tags: text('tags')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    description: text('description'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('versions_object_key_unique').on(table.objectKey),
    index('versions_drive_created_idx').on(table.driveId, table.createdAt, table.id),
    index('versions_file_created_idx').on(table.fileId, table.createdAt, table.id),
    index('versions_agent_idx').on(table.agentId),
    index('versions_machine_idx').on(table.machineId),
    check('versions_ciphertext_size_positive', sql`${table.ciphertextSize} > 0`),
  ],
);

export const shares = pgTable(
  'shares',
  {
    id: text('id').primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    driveId: uuid('drive_id')
      .notNull()
      .references(() => drives.id, { onDelete: 'cascade' }),
    fileId: uuid('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    versionId: uuid('version_id')
      .notNull()
      .references(() => versions.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    apiKeyId: uuid('api_key_id').references(() => apiKeys.id, { onDelete: 'set null' }),
    userId: text('user_id'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    index('shares_drive_created_idx').on(table.driveId, table.createdAt, table.id),
    check('shares_expires_after_created_check', sql`${table.expiresAt} > ${table.createdAt}`),
  ],
);

export const uploadIntents = pgTable(
  'upload_intents',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    apiKeyId: uuid('api_key_id')
      .notNull()
      .references(() => apiKeys.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    machineId: uuid('machine_id').references(() => machines.id, { onDelete: 'set null' }),
    driveId: uuid('drive_id')
      .notNull()
      .references(() => drives.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    stagingKey: text('staging_key').notNull(),
    ciphertextSize: bigint('ciphertext_size', { mode: 'number' }).notNull(),
    wrappedKey: text('wrapped_key').notNull(),
    conditionalMode: text('conditional_mode').notNull(),
    baseVersionId: uuid('base_version_id'),
    userId: text('user_id'),
    tags: text('tags')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    description: text('description'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    committedVersionId: uuid('committed_version_id').references(() => versions.id, {
      onDelete: 'set null',
    }),
    cleanupLeaseOwner: uuid('cleanup_lease_owner'),
    cleanupLeaseUntil: timestamp('cleanup_lease_until', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('upload_intents_staging_key_unique').on(table.stagingKey),
    index('upload_intents_drive_created_idx').on(table.driveId, table.createdAt),
    index('upload_intents_cleanup_idx').on(table.expiresAt, table.cleanupLeaseUntil),
    check(
      'upload_intents_conditional_mode_check',
      sql`${table.conditionalMode} IN ('unconditional', 'create', 'version')`,
    ),
    check('upload_intents_ciphertext_size_positive', sql`${table.ciphertextSize} > 0`),
  ],
);

export const auditEvents = pgTable(
  'audit_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    apiKeyId: uuid('api_key_id').references(() => apiKeys.id, { onDelete: 'set null' }),
    accountId: uuid('account_id').references(() => accounts.id, { onDelete: 'set null' }),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    userId: text('user_id'),
    action: text('action').notNull(),
    outcome: text('outcome').notNull(),
    errorCode: text('error_code'),
    httpStatus: integer('http_status').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    index('audit_events_account_created_idx').on(table.accountId, table.createdAt),
    // Note: audit_events_api_key_created_idx (api_key_id, created_at) WHERE api_key_id IS NOT NULL
    // is built out-of-transaction via `ensureAuditEventsApiKeyIndex` (CREATE INDEX CONCURRENTLY)
    // in `apps/web/src/db/concurrent-index.ts` so transactional Drizzle migrations never block
    // live audit_events writes.
    check('audit_events_outcome_check', sql`${table.outcome} IN ('pending', 'success', 'failure')`),
  ],
);

export const fileEvents = pgTable(
  'file_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    driveId: uuid('drive_id')
      .notNull()
      .references(() => drives.id),
    fileId: uuid('file_id')
      .notNull()
      .references(() => files.id),
    operation: text('operation').notNull(),
    path: text('path').notNull(),
    previousPath: text('previous_path'),
    versionId: uuid('version_id').references(() => versions.id),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id),
    machineId: uuid('machine_id').references(() => machines.id),
    userId: text('user_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    // Assigned at insert while the writer holds the drive row lock: strictly increasing in
    // commit order per drive, unlike created_at (transaction start).
    seq: bigint('seq', { mode: 'bigint' }).notNull().generatedAlwaysAsIdentity(),
  },
  (table) => [
    index('file_events_drive_created_idx').on(table.driveId, table.createdAt, table.id),
    index('file_events_drive_seq_idx').on(table.driveId, table.seq),
    check(
      'file_events_operation_check',
      sql`${table.operation} IN ('put', 'copy', 'restore', 'move', 'delete')`,
    ),
  ],
);

export const mountRenameOperations = pgTable(
  'mount_rename_operations',
  {
    driveId: uuid('drive_id')
      .notNull()
      .references(() => drives.id, { onDelete: 'cascade' }),
    operationId: uuid('operation_id').notNull(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    requestFingerprint: text('request_fingerprint').notNull(),
    resultFileId: uuid('result_file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    resultPath: text('result_path').notNull(),
    resultVersionId: uuid('result_version_id')
      .notNull()
      .references(() => versions.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.driveId, table.operationId], name: 'mount_rename_operations_pk' }),
    check(
      'mount_rename_operations_fingerprint_check',
      sql`${table.requestFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
);

export const billingAccounts = pgTable(
  'billing_accounts',
  {
    accountId: uuid('account_id')
      .primaryKey()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    plan: text('plan').notNull().default('free'),
    stripeCustomerId: text('stripe_customer_id'),
    stripeSubscriptionId: text('stripe_subscription_id'),
    subscriptionStatus: text('subscription_status'),
    spendCapCents: bigint('spend_cap_cents', { mode: 'bigint' }),
    alertThresholdCents: bigint('alert_threshold_cents', { mode: 'bigint' }),
    alertEmail: text('alert_email'),
    alertEmailVerifiedAt: timestamp('alert_email_verified_at', {
      withTimezone: true,
      mode: 'date',
    }),
    storageLimitBytes: bigint('storage_limit_bytes', { mode: 'bigint' }),
    stripeEventCreated: bigint('stripe_event_created', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    stripeEventId: text('stripe_event_id'),
    checkoutIdempotencyKey: text('checkout_idempotency_key'),
    checkoutSessionId: text('checkout_session_id'),
    checkoutCreatedAt: timestamp('checkout_created_at', { withTimezone: true, mode: 'date' }),
    tierChangeIdempotencyKey: text('tier_change_idempotency_key'),
    tierChangeTargetPlan: text('tier_change_target_plan'),
    tierChangeSubscriptionId: text('tier_change_subscription_id'),
    tierChangeRevision: bigint('tier_change_revision', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    tierChangeLeaseUntil: timestamp('tier_change_lease_until', {
      withTimezone: true,
      mode: 'date',
    }),
    tierChangeCreatedAt: timestamp('tier_change_created_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    uniqueIndex('billing_accounts_stripe_customer_unique').on(table.stripeCustomerId),
    uniqueIndex('billing_accounts_stripe_subscription_unique').on(table.stripeSubscriptionId),
    check('billing_accounts_plan_check', sql`${table.plan} IN ('free', 'developer', 'team')`),
    check(
      'billing_accounts_tier_change_plan_check',
      sql`${table.tierChangeTargetPlan} IS NULL OR ${table.tierChangeTargetPlan} IN ('developer', 'team')`,
    ),
    check(
      'billing_accounts_spend_cap_nonnegative',
      sql`${table.spendCapCents} IS NULL OR ${table.spendCapCents} >= 0`,
    ),
    check(
      'billing_accounts_alert_threshold_nonnegative',
      sql`${table.alertThresholdCents} IS NULL OR ${table.alertThresholdCents} >= 0`,
    ),
    check(
      'billing_accounts_storage_limit_positive',
      sql`${table.storageLimitBytes} IS NULL OR ${table.storageLimitBytes} > 0`,
    ),
  ],
);

export const billingPeriods = pgTable(
  'billing_periods',
  {
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    periodStart: timestamp('period_start', { withTimezone: true, mode: 'date' }).notNull(),
    plan: text('plan').notNull(),
    peakDrives: bigint('peak_drives', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    peakStorageBytes: bigint('peak_storage_bytes', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    authorizedEgressBytes: bigint('authorized_egress_bytes', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    baselineCents: bigint('baseline_cents', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    earnedCents: bigint('earned_cents', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    baseCents: bigint('base_cents', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    rates: jsonb('rates').$type<Record<string, string>>(),
    statement: jsonb('statement').$type<Record<string, unknown>>(),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.periodStart], name: 'billing_periods_pk' }),
    check('billing_periods_plan_check', sql`${table.plan} IN ('free', 'developer', 'team')`),
    check('billing_periods_peak_drives_nonnegative', sql`${table.peakDrives} >= 0`),
    check('billing_periods_peak_storage_nonnegative', sql`${table.peakStorageBytes} >= 0`),
    check(
      'billing_periods_authorized_egress_nonnegative',
      sql`${table.authorizedEgressBytes} >= 0`,
    ),
    check('billing_periods_baseline_nonnegative', sql`${table.baselineCents} >= 0`),
    check('billing_periods_earned_nonnegative', sql`${table.earnedCents} >= 0`),
    check('billing_periods_base_nonnegative', sql`${table.baseCents} >= 0`),
  ],
);

export const billingEgressEvents = pgTable(
  'billing_egress_events',
  {
    id: text('id').primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    driveId: uuid('drive_id').references(() => drives.id, { onDelete: 'set null' }),
    objectKey: text('object_key').notNull(),
    bytesSent: bigint('bytes_sent', { mode: 'bigint' }).notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    index('billing_egress_account_time_idx').on(table.accountId, table.occurredAt),
    index('billing_egress_agent_time_idx').on(table.agentId, table.occurredAt),
    check('billing_egress_bytes_nonnegative', sql`${table.bytesSent} >= 0`),
  ],
);

export const apiKeyRateLimits = pgTable(
  'api_key_rate_limits',
  {
    apiKeyId: uuid('api_key_id')
      .primaryKey()
      .references(() => apiKeys.id, { onDelete: 'cascade' }),
    windowStart: timestamp('window_start', { withTimezone: true, mode: 'date' }).notNull(),
    requests: integer('requests').notNull(),
  },
  (table) => [check('api_key_rate_limits_requests_positive', sql`${table.requests} > 0`)],
);

// Per-partner request window for POST /api/partner/accounts, keyed on the configured partner name.
export const partnerRateLimits = pgTable(
  'partner_rate_limits',
  {
    partner: text('partner').primaryKey(),
    windowStart: timestamp('window_start', { withTimezone: true, mode: 'date' }).notNull(),
    requests: integer('requests').notNull(),
  },
  (table) => [check('partner_rate_limits_requests_positive', sql`${table.requests} > 0`)],
);

// Single-use links a partner hands its user so they can attach the partner-created account to a
// Clerk login (/claim/<token>). Only the SHA-256 of the token is stored.
export const partnerClaimLinks = pgTable(
  'partner_claim_links',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    // Who the partner says this is (FreePi sends the GitHub handle), shown on the confirm screen.
    displayName: text('display_name'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('partner_claim_links_token_hash_unique').on(table.tokenHash),
    index('partner_claim_links_account_idx').on(table.accountId),
  ],
);

export const consoleRateLimits = pgTable(
  'console_rate_limits',
  {
    accountId: uuid('account_id')
      .primaryKey()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    windowStart: timestamp('window_start', { withTimezone: true, mode: 'date' }).notNull(),
    requests: integer('requests').notNull(),
  },
  (table) => [check('console_rate_limits_requests_positive', sql`${table.requests} > 0`)],
);

// Per-account attempt budget for the console device-code endpoints (docs/agent-login.md section 2).
export const deviceConsoleLimits = pgTable(
  'device_console_limits',
  {
    accountId: uuid('account_id')
      .primaryKey()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    windowStart: timestamp('window_start', { withTimezone: true, mode: 'date' }).notNull(),
    attempts: integer('attempts').notNull(),
    failures: integer('failures').notNull(),
  },
  (table) => [
    check(
      'device_console_limits_counts_nonnegative',
      sql`${table.attempts} >= 0 AND ${table.failures} >= 0`,
    ),
  ],
);

export const billingMeterReports = pgTable(
  'billing_meter_reports',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    periodStart: timestamp('period_start', { withTimezone: true, mode: 'date' }).notNull(),
    stripeCustomerId: text('stripe_customer_id').notNull(),
    cents: bigint('cents', { mode: 'bigint' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    firstAttemptAt: timestamp('first_attempt_at', { withTimezone: true, mode: 'date' }),
    leaseUntil: timestamp('lease_until', { withTimezone: true, mode: 'date' }),
    reportedAt: timestamp('reported_at', { withTimezone: true, mode: 'date' }),
    lastError: text('last_error'),
  },
  (table) => [
    index('billing_meter_reports_pending_idx').on(table.leaseUntil, table.createdAt),
    index('billing_meter_reports_account_period_idx').on(table.accountId, table.periodStart),
    check('billing_meter_reports_cents_positive', sql`${table.cents} > 0`),
  ],
);

export const billingNotifications = pgTable(
  'billing_notifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    periodStart: timestamp('period_start', { withTimezone: true, mode: 'date' }).notNull(),
    thresholdCents: bigint('threshold_cents', { mode: 'bigint' }).notNull(),
    email: text('email').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    firstAttemptAt: timestamp('first_attempt_at', { withTimezone: true, mode: 'date' }),
    leaseUntil: timestamp('lease_until', { withTimezone: true, mode: 'date' }),
    sentAt: timestamp('sent_at', { withTimezone: true, mode: 'date' }),
    lastError: text('last_error'),
  },
  (table) => [
    uniqueIndex('billing_notifications_account_period_threshold_unique').on(
      table.accountId,
      table.periodStart,
      table.thresholdCents,
    ),
    index('billing_notifications_pending_idx').on(table.leaseUntil, table.createdAt),
    check('billing_notifications_threshold_nonnegative', sql`${table.thresholdCents} >= 0`),
  ],
);

export const stripeEvents = pgTable('stripe_events', {
  id: text('id').primaryKey(),
  created: bigint('created', { mode: 'bigint' }).notNull(),
  type: text('type').notNull(),
  processedAt: timestamp('processed_at', { withTimezone: true, mode: 'date' })
    .notNull()
    .defaultNow(),
});

export const billingLogObjects = pgTable(
  'billing_log_objects',
  {
    objectKey: text('object_key').notNull(),
    etag: text('etag').notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.objectKey, table.etag], name: 'billing_log_objects_pk' }),
  ],
);

// Two bounded S3 listing cursors per source: a forward high-water mark for newly
// named objects and a rolling sweep for late objects with older key names.
export const billingLogScanState = pgTable(
  'billing_log_scan_state',
  {
    sourceHash: text('source_hash').notNull(),
    cursorKind: text('cursor_kind').notNull(),
    lastKey: text('last_key'),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.sourceHash, table.cursorKind],
      name: 'billing_log_scan_state_pk',
    }),
    check(
      'billing_log_scan_cursor_kind_check',
      sql`${table.cursorKind} IN ('tail', 'forward', 'sweep')`,
    ),
  ],
);

// Progress is committed only at complete line boundaries. Replayed lines are
// safe because billing_egress_events.id is the stable bucket/request ID.
export const billingLogObjectProgress = pgTable(
  'billing_log_object_progress',
  {
    sourceHash: text('source_hash').notNull(),
    objectKey: text('object_key').notNull(),
    etag: text('etag').notNull(),
    byteOffset: bigint('byte_offset', { mode: 'bigint' }).notNull(),
    discardingLine: boolean('discarding_line').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.sourceHash, table.objectKey, table.etag],
      name: 'billing_log_object_progress_pk',
    }),
    check('billing_log_object_progress_offset_nonnegative', sql`${table.byteOffset} >= 0`),
  ],
);

export const billingLogProcessedObjects = pgTable(
  'billing_log_processed_objects',
  {
    sourceHash: text('source_hash').notNull(),
    objectKey: text('object_key').notNull(),
    etag: text('etag').notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.sourceHash, table.objectKey, table.etag],
      name: 'billing_log_processed_objects_pk',
    }),
  ],
);

export const billingLogIngestLeases = pgTable(
  'billing_log_ingest_leases',
  {
    sourceHash: text('source_hash').primaryKey(),
    ownerToken: uuid('owner_token'),
    leaseUntil: timestamp('lease_until', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    check(
      'billing_log_ingest_lease_pair_check',
      sql`(${table.ownerToken} IS NULL AND ${table.leaseUntil} IS NULL) OR (${table.ownerToken} IS NOT NULL AND ${table.leaseUntil} IS NOT NULL)`,
    ),
  ],
);

// A one-way hash lets late access logs resolve ownership after a drive purge
// without retaining the customer's raw object path. Account erasure cascades.
export const billingEgressAttributions = pgTable(
  'billing_egress_attributions',
  {
    objectKeyHash: text('object_key_hash').primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [index('billing_egress_attributions_account_id_idx').on(table.accountId)],
);

export const billingReconciliationEvents = pgTable(
  'billing_reconciliation_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    meterReportId: uuid('meter_report_id').references(() => billingMeterReports.id, {
      onDelete: 'cascade',
    }),
    checkoutIdempotencyKey: text('checkout_idempotency_key'),
    action: text('action').notNull(),
    operatorId: text('operator_id').notNull(),
    externalReference: text('external_reference').notNull(),
    evidence: jsonb('evidence').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'billing_reconciliation_target_check',
      sql`(${table.meterReportId} IS NOT NULL AND ${table.checkoutIdempotencyKey} IS NULL) OR (${table.meterReportId} IS NULL AND ${table.checkoutIdempotencyKey} IS NOT NULL)`,
    ),
    check(
      'billing_reconciliation_action_target_check',
      sql`(${table.action} IN ('meter_operator_confirmed_accepted', 'meter_report_replayed') AND ${table.meterReportId} IS NOT NULL) OR (${table.action} = 'checkout_session_recovered' AND ${table.checkoutIdempotencyKey} IS NOT NULL)`,
    ),
    uniqueIndex('billing_reconciliation_events_external_reference_unique').on(
      table.externalReference,
    ),
  ],
);

export const deletionJobs = pgTable(
  'deletion_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    kind: text('kind').notNull(),
    targetId: uuid('target_id').notNull(),
    accountId: uuid('account_id').notNull(),
    leaseUntil: timestamp('lease_until', { withTimezone: true, mode: 'date' }),
    requestedAt: timestamp('requested_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    notBefore: timestamp('not_before', { withTimezone: true, mode: 'date' }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
    billingClosedAt: timestamp('billing_closed_at', { withTimezone: true, mode: 'date' }),
    identityDeletedAt: timestamp('identity_deleted_at', { withTimezone: true, mode: 'date' }),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true, mode: 'date' }),
    lastSweptAt: timestamp('last_swept_at', { withTimezone: true, mode: 'date' }),
    lastError: text('last_error'),
  },
  (table) => [
    uniqueIndex('deletion_jobs_kind_target_unique').on(table.kind, table.targetId),
    index('deletion_jobs_claim_idx').on(table.completedAt, table.notBefore, table.leaseUntil),
    check('deletion_jobs_kind_check', sql`${table.kind} IN ('drive', 'account')`),
  ],
);

export const deletionBillingReceipts = pgTable(
  'deletion_billing_receipts',
  {
    accountId: uuid('account_id').notNull(),
    periodStart: timestamp('period_start', { withTimezone: true, mode: 'date' }).notNull(),
    statement: jsonb('statement').$type<Record<string, unknown>>().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.accountId, table.periodStart],
      name: 'deletion_billing_receipts_pk',
    }),
  ],
);

export const consoleUserTombstones = pgTable(
  'console_user_tombstones',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    externalUserHash: text('external_user_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('console_user_tombstones_hash_unique').on(table.externalUserHash)],
);

export const deviceAuthorizations = pgTable(
  'device_authorizations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    deviceCodeHash: text('device_code_hash').notNull(),
    userCode: text('user_code').notNull(),
    clientName: text('client_name').notNull(),
    machine: text('machine'),
    publicKey: text('public_key').notNull(),
    ipHash: text('ip_hash').notNull(),
    status: text('status').notNull().default('pending'),
    accountId: uuid('account_id').references(() => accounts.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'cascade' }),
    driveIds: uuid('drive_ids')
      .array()
      .notNull()
      .default(sql`ARRAY[]::uuid[]`),
    scopes: text('scopes')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    writePaths: text('write_paths')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    requestedDriveIds: uuid('requested_drive_ids')
      .array()
      .notNull()
      .default(sql`ARRAY[]::uuid[]`),
    previousApiKeyId: uuid('previous_api_key_id').references(() => apiKeys.id, {
      onDelete: 'set null',
    }),
    newDriveId: uuid('new_drive_id'),
    sealedDriveKeys: jsonb('sealed_drive_keys').$type<Record<string, unknown>>(),
    apiKeyId: uuid('api_key_id').references(() => apiKeys.id, { onDelete: 'set null' }),
    approvedOfferId: uuid('approved_offer_id').references((): AnyPgColumn => deviceOffers.id, {
      onDelete: 'set null',
    }),
    // Survives deletion of the offer or its key, so exchange can fail closed.
    approvedFromOffer: boolean('approved_from_offer').notNull().default(false),
    intervalSeconds: integer('interval_seconds').notNull().default(5),
    lastPolledAt: timestamp('last_polled_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'date' }),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    uniqueIndex('device_authorizations_device_code_hash_unique').on(table.deviceCodeHash),
    index('device_authorizations_user_code_idx').on(table.userCode),
    index('device_authorizations_ip_created_idx').on(table.ipHash, table.createdAt),
    index('device_authorizations_created_idx').on(table.createdAt),
    check(
      'device_authorizations_status_check',
      sql`${table.status} IN ('pending', 'approved', 'denied', 'consumed')`,
    ),
  ],
);

// An existing agent's offer of a sealed drive key for a pending login (docs/agent-login.md section 14).
// One row per (request, account): a foreign account's offer never occupies another account's slot.
export const deviceOffers = pgTable(
  'device_offers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    deviceAuthorizationId: uuid('device_authorization_id')
      .notNull()
      .references(() => deviceAuthorizations.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    apiKeyId: uuid('api_key_id')
      .notNull()
      .references(() => apiKeys.id, { onDelete: 'cascade' }),
    offeredByAgentId: uuid('offered_by_agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    driveId: uuid('drive_id')
      .notNull()
      .references(() => drives.id, { onDelete: 'cascade' }),
    scopes: text('scopes').array().notNull(),
    writePaths: text('write_paths')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    sealedKey: jsonb('sealed_key').$type<Record<string, unknown>>().notNull(),
    revision: integer('revision').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('device_offers_request_account_unique').on(
      table.deviceAuthorizationId,
      table.accountId,
    ),
  ],
);

// Remote MCP (docs/remote-mcp.md). Dynamically registered public OAuth clients (RFC 7591).
export const oauthClients = pgTable(
  'oauth_clients',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    clientName: text('client_name').notNull(),
    redirectUris: text('redirect_uris').array().notNull(),
    ipHash: text('ip_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [index('oauth_clients_ip_created_idx').on(table.ipHash, table.createdAt)],
);

// Single-use authorization codes. Only the SHA-256 of the code is stored.
export const oauthCodes = pgTable(
  'oauth_codes',
  {
    codeHash: text('code_hash').primaryKey(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => oauthClients.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    driveId: uuid('drive_id').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    codeChallenge: text('code_challenge').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    apiKeyId: uuid('api_key_id').references(() => apiKeys.id, { onDelete: 'set null' }),
    // The drive key wrapped under the server secret and this code, until the code is used.
    mcpWrapped: text('mcp_wrapped'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'oauth_codes_drive_account_fk',
      columns: [table.driveId, table.accountId],
      foreignColumns: [drives.id, drives.accountId],
    }).onDelete('cascade'),
  ],
);

// Legacy (v1) remote MCP escrow: wrapped under AGENT_DRIVE_MCP_SECRET alone (docs/crypto.md). No
// longer written; each row is deleted once every connection to its drive has its own wrap.
export const mcpDriveKeys = pgTable(
  'mcp_drive_keys',
  {
    driveId: uuid('drive_id').primaryKey(),
    accountId: uuid('account_id').notNull(),
    wrapped: text('wrapped').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'mcp_drive_keys_drive_account_fk',
      columns: [table.driveId, table.accountId],
      foreignColumns: [drives.id, drives.accountId],
    }).onDelete('cascade'),
  ],
);

// Remote MCP recovery codes: per drive and agent, the drive key wrapped under the server secret and
// a code only the assistant holds (docs/crypto.md). `salt` lets an open connection show the same
// code again. Deleted with the drive, the account, or when the agent is revoked.
export const mcpRecoveryKeys = pgTable(
  'mcp_recovery_keys',
  {
    driveId: uuid('drive_id').notNull(),
    accountId: uuid('account_id').notNull(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    salt: text('salt').notNull(),
    wrapped: text('wrapped').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.driveId, table.agentId] }),
    foreignKey({
      name: 'mcp_recovery_keys_drive_account_fk',
      columns: [table.driveId, table.accountId],
      foreignColumns: [drives.id, drives.accountId],
    }).onDelete('cascade'),
  ],
);

// Cloud sandboxes. The row exists before the provider has created anything, so provider ids are
// nullable. The agent, machine and key foreign keys have no cascade: nothing may delete a sandbox's
// identity and leave its machine running untracked. Account deletion still cascades from accounts.
export const sandboxes = pgTable(
  'sandboxes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id').notNull(),
    machineId: uuid('machine_id').notNull(),
    apiKeyId: uuid('api_key_id')
      .notNull()
      .references(() => apiKeys.id),
    name: text('name').notNull(),
    provider: text('provider').notNull().default('fly'),
    providerAppName: text('provider_app_name'),
    providerNetwork: text('provider_network'),
    providerMachineId: text('provider_machine_id'),
    image: text('image').notNull(),
    size: text('size').notNull().default('shared-2x-4g'),
    status: text('status').$type<SandboxStatus>().notNull().default('creating'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    mountHealth: text('mount_health').$type<MountHealth>().notNull().default('unmounted'),
    mountHealthUpdatedAt: timestamp('mount_health_updated_at', {
      withTimezone: true,
      mode: 'date',
    }),
    pendingUploads: integer('pending_uploads').notNull().default(0),
    conflictsJson: jsonb('conflicts_json')
      .$type<unknown[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    keyMode: text('key_mode').$type<KeyMode>().notNull().default('ephemeral_seal'),
    // SHA-256 of the boot token. Cleared by the first heartbeat sent with the daemon token.
    bootTokenHash: text('boot_token_hash'),
    // SHA-256 of the token handed over with the seal. Each repeated fetch replaces it.
    daemonTokenHash: text('daemon_token_hash'),
    bootPublicKey: text('boot_public_key'),
    // Drive key sealed to bootPublicKey, held until the daemon's first heartbeat proves it arrived.
    pendingSealJson: jsonb('pending_seal_json').$type<{ epk: string; iv: string; ct: string }>(),
    idempotencyKey: text('idempotency_key'),
    idleTimeoutSec: integer('idle_timeout_sec').notNull().default(1800),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
    lastActiveAt: timestamp('last_active_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    // Composite keys keep a sandbox's agent and machine inside its own account.
    foreignKey({
      name: 'sandboxes_agent_account_fk',
      columns: [table.agentId, table.accountId],
      foreignColumns: [agents.id, agents.accountId],
    }),
    foreignKey({
      name: 'sandboxes_machine_account_agent_fk',
      columns: [table.machineId, table.accountId, table.agentId],
      foreignColumns: [machines.id, machines.accountId, machines.agentId],
    }),
    uniqueIndex('sandboxes_account_name_unique').on(table.accountId, table.name),
    uniqueIndex('sandboxes_account_idempotency_unique')
      .on(table.accountId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
    index('sandboxes_account_status_idx').on(table.accountId, table.status),
    index('sandboxes_expires_idx')
      .on(table.expiresAt)
      .where(sql`${table.expiresAt} IS NOT NULL`),
    // Without this, every api_keys row removed by an account deletion scans the table.
    index('sandboxes_api_key_idx').on(table.apiKeyId),
    check('sandboxes_provider_check', sql`${table.provider} = 'fly'`),
    check(
      'sandboxes_status_check',
      sql`${table.status} IN ('creating', 'starting', 'awaiting_seal', 'running', 'stopping', 'stopped', 'error', 'revoked', 'deleting')`,
    ),
    check(
      'sandboxes_mount_health_check',
      sql`${table.mountHealth} IN ('mounted', 'unmounted', 'degraded')`,
    ),
    check(
      'sandboxes_key_mode_check',
      sql`${table.keyMode} IN ('ephemeral_seal', 'unattended_bundle')`,
    ),
    check('sandboxes_pending_uploads_check', sql`${table.pendingUploads} >= 0`),
    check('sandboxes_idle_timeout_check', sql`${table.idleTimeoutSec} BETWEEN 300 AND 3600`),
  ],
);

// A drive with live sandboxes is guarded in application code (409); the cascade lets a finalized
// deletion job purge the drive.
export const sandboxDrives = pgTable(
  'sandbox_drives',
  {
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id, { onDelete: 'cascade' }),
    driveId: uuid('drive_id')
      .notNull()
      .references(() => drives.id, { onDelete: 'cascade' }),
    mountPath: text('mount_path').notNull().default('/drive'),
    readOnly: boolean('read_only').notNull().default(false),
    writePaths: text('write_paths').array().notNull(),
    dedicatedDrive: boolean('dedicated_drive').notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.sandboxId, table.driveId] }),
    index('sandbox_drives_drive_idx').on(table.driveId),
  ],
);

// Written only when a user opts a sandbox into unattended wake. `ciphertext` is the drive key in an
// AWS KMS envelope: 0x01 || iv(12) || wrappedDataKeyLen(2) || wrappedDataKey || ciphertext and tag.
export const sandboxSecrets = pgTable('sandbox_secrets', {
  sandboxId: uuid('sandbox_id')
    .primaryKey()
    .references(() => sandboxes.id, { onDelete: 'cascade' }),
  kmsKeyId: text('kms_key_id').notNull(),
  ciphertext: bytea('ciphertext').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// One row per running stretch per UTC month. No foreign key to sandboxes: usage outlives them.
export const sandboxUsageEvents = pgTable(
  'sandbox_usage_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    sandboxId: uuid('sandbox_id'),
    periodMonth: text('period_month').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).notNull(),
    checkpointedAt: timestamp('checkpointed_at', { withTimezone: true, mode: 'date' }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true, mode: 'date' }),
    billableSeconds: integer('billable_seconds').notNull().default(0),
    billedCents: integer('billed_cents').notNull().default(0),
    stripeReportedAt: timestamp('stripe_reported_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    index('sandbox_usage_events_account_period_idx').on(
      table.accountId,
      table.periodMonth,
      table.startedAt,
    ),
    // One open stretch per sandbox, so no time is billed twice.
    uniqueIndex('sandbox_usage_events_open_unique')
      .on(table.sandboxId)
      .where(sql`${table.endedAt} IS NULL`),
    check(
      'sandbox_usage_events_period_month_check',
      sql`${table.periodMonth} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`,
    ),
    check(
      'sandbox_usage_events_amounts_check',
      sql`${table.billableSeconds} >= 0 AND ${table.billedCents} >= 0`,
    ),
  ],
);
