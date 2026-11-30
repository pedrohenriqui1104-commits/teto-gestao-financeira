import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { scrypt, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import pg from 'pg';
import {
  createBeatrizDemoWorkspace,
  createLucasDemoWorkspace,
} from '../data/seedData.ts';
import type {
  BillingSubscriptionStatus,
  PlanTier,
  PublicAccountSummary,
  WorkspaceState,
} from '../domain/types.ts';

const scryptAsync = promisify(scrypt);

export interface DbUserRow {
  id: string;
  name: string;
  email: string;
  roleLabel: string;
  passwordHash: string;
  passwordSalt: string;
  isDemo: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DbSessionRow {
  id: string;
  userId: string;
  tokenHash: string;
  rememberMe: boolean;
  expiresAt: string;
  createdAt: string;
  lastSeenAt: string;
}

export interface DbPasswordResetRow {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export interface DbWorkspaceRow {
  userId: string;
  version: number;
  state: WorkspaceState;
  updatedAt: string;
}

export interface DbBillingRow {
  userId: string;
  plan: PlanTier;
  status: BillingSubscriptionStatus;
  gateway: string;
  paymentMethod: 'pix' | 'cartao' | null;
  trialEndsAt: string | null;
  externalId: string | null;
  updatedAt: string;
}

export interface DatabaseClient {
  readonly dialect: 'sqlite' | 'postgres';
  init(): Promise<void>;
  close(): Promise<void>;
  findUserByEmail(email: string): Promise<DbUserRow | null>;
  findUserById(id: string): Promise<DbUserRow | null>;
  listPublicUsers(): Promise<PublicAccountSummary[]>;
  createUser(
    input: Omit<DbUserRow, 'createdAt' | 'updatedAt'> & { initialWorkspace: WorkspaceState }
  ): Promise<DbUserRow>;
  updateUserPassword(userId: string, passwordHash: string, passwordSalt: string): Promise<void>;
  createSession(input: {
    id: string;
    userId: string;
    tokenHash: string;
    rememberMe: boolean;
    expiresAt: string;
  }): Promise<void>;
  findActiveSessionWithUser(
    tokenHash: string,
    nowIso?: string
  ): Promise<{ session: DbSessionRow; user: DbUserRow } | null>;
  touchSession(sessionId: string, nowIso?: string): Promise<void>;
  deleteSessionByHash(tokenHash: string): Promise<void>;
  deleteUserSessions(userId: string): Promise<void>;
  createPasswordResetToken(input: {
    id: string;
    userId: string;
    tokenHash: string;
    expiresAt: string;
  }): Promise<void>;
  consumePasswordResetToken(tokenHash: string, nowIso?: string): Promise<DbPasswordResetRow | null>;
  getWorkspaceByUserId(userId: string): Promise<DbWorkspaceRow | null>;
  upsertWorkspace(userId: string, state: WorkspaceState): Promise<DbWorkspaceRow>;
  getBillingSubscription(userId: string): Promise<DbBillingRow | null>;
  upsertBillingSubscription(input: Omit<DbBillingRow, 'updatedAt'>): Promise<DbBillingRow>;
  recordAuditEvent(input: {
    userId?: string | null;
    eventType: string;
    metadata?: Record<string, unknown>;
  }): Promise<void>;
}

const MIGRATION_001_ID = '001_initial';

const MIGRATION_001_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    role_label TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    is_demo INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    remember_me INTEGER NOT NULL DEFAULT 1,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id)`,
  `CREATE TABLE IF NOT EXISTS password_reset_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS workspaces (
    user_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    state_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS billing_subscriptions (
    user_id TEXT PRIMARY KEY,
    plan TEXT NOT NULL,
    status TEXT NOT NULL,
    gateway TEXT NOT NULL,
    payment_method TEXT,
    trial_ends_at TEXT,
    external_id TEXT,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS audit_events (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    event_type TEXT NOT NULL,
    metadata_json TEXT,
    created_at TEXT NOT NULL
  )`,
];

function mapUserRow(row: Record<string, unknown>): DbUserRow {
  return {
    id: String(row.id),
    name: String(row.name),
    email: String(row.email),
    roleLabel: String(row.role_label),
    passwordHash: String(row.password_hash),
    passwordSalt: String(row.password_salt),
    isDemo: Number(row.is_demo) === 1 || row.is_demo === true,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapBillingRow(row: Record<string, unknown>): DbBillingRow {
  const pm = row.payment_method;
  return {
    userId: String(row.user_id),
    plan: row.plan === 'premium' ? 'premium' : 'free',
    status:
      row.status === 'active_paid' ||
      row.status === 'pending_checkout' ||
      row.status === 'preview_demo'
        ? row.status
        : 'free',
    gateway: String(row.gateway),
    paymentMethod: pm === 'pix' || pm === 'cartao' ? pm : null,
    trialEndsAt: row.trial_ends_at ? String(row.trial_ends_at) : null,
    externalId: row.external_id ? String(row.external_id) : null,
    updatedAt: String(row.updated_at),
  };
}

function toSqliteQuery(
  sql: string,
  params: unknown[]
): { sql: string; params: SQLInputValue[] } {
  const ordered: SQLInputValue[] = [];
  let result = '';
  let inSingleQuote = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      result += ch;
      if (inSingleQuote && sql[i + 1] === "'") {
        result += "'";
        i += 1;
      } else {
        inSingleQuote = !inSingleQuote;
      }
      continue;
    }

    if (!inSingleQuote && ch === '$') {
      let j = i + 1;
      while (j < sql.length && sql[j] >= '0' && sql[j] <= '9') {
        j += 1;
      }
      if (j > i + 1) {
        const idx = Number(sql.slice(i + 1, j)) - 1;
        const val = params[idx];
        ordered.push(
          val === undefined ? null : (val as SQLInputValue)
        );
        result += '?';
        i = j - 1;
        continue;
      }
    }

    result += ch;
  }

  return { sql: result, params: ordered };
}

class SqlQueryAdapter {
  constructor(
    readonly dialect: 'sqlite' | 'postgres',
    private readonly execQuery: (
      sql: string,
      params?: unknown[]
    ) => Promise<Array<Record<string, unknown>>>,
    private readonly execRun: (sql: string, params?: unknown[]) => Promise<void>,
    private readonly execTransaction: (fn: () => Promise<void>) => Promise<void>
  ) {}

  async runMigrations(): Promise<void> {
    await this.execRun(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      )`
    );

    const existing = await this.execQuery(
      `SELECT id FROM schema_migrations WHERE id = $1`,
      [MIGRATION_001_ID]
    );
    if (existing.length > 0) return;

    await this.execTransaction(async () => {
      for (const stmt of MIGRATION_001_STATEMENTS) {
        await this.execRun(stmt);
      }
      await this.execRun(
        `INSERT INTO schema_migrations (id, applied_at) VALUES ($1, $2)`,
        [MIGRATION_001_ID, new Date().toISOString()]
      );
    });
  }

  async findUserByEmail(email: string): Promise<DbUserRow | null> {
    const rows = await this.execQuery(
      `SELECT id, name, email, role_label, password_hash, password_salt, is_demo, created_at, updated_at
       FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      [email.trim().toLowerCase()]
    );
    return rows[0] ? mapUserRow(rows[0]) : null;
  }

  async findUserById(id: string): Promise<DbUserRow | null> {
    const rows = await this.execQuery(
      `SELECT id, name, email, role_label, password_hash, password_salt, is_demo, created_at, updated_at
       FROM users WHERE id = $1 LIMIT 1`,
      [id]
    );
    return rows[0] ? mapUserRow(rows[0]) : null;
  }

  async listPublicUsers(): Promise<PublicAccountSummary[]> {
    const rows = await this.execQuery(
      `SELECT id, name, email, role_label, is_demo FROM users ORDER BY is_demo DESC, created_at ASC`
    );
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      email: String(r.email),
      roleLabel: String(r.role_label),
      isDemo: Number(r.is_demo) === 1 || r.is_demo === true,
    }));
  }

  async createUser(
    input: Omit<DbUserRow, 'createdAt' | 'updatedAt'> & { initialWorkspace: WorkspaceState }
  ): Promise<DbUserRow> {
    const now = new Date().toISOString();
    const normalizedEmail = input.email.trim().toLowerCase();
    const plan = input.initialWorkspace.profile.plan === 'premium' ? 'premium' : 'free';
    const billingStatus: BillingSubscriptionStatus =
      input.isDemo && plan === 'premium' ? 'preview_demo' : 'free';

    await this.execTransaction(async () => {
      await this.execRun(
        `INSERT INTO users (id, name, email, role_label, password_hash, password_salt, is_demo, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          input.id,
          input.name,
          normalizedEmail,
          input.roleLabel,
          input.passwordHash,
          input.passwordSalt,
          input.isDemo ? 1 : 0,
          now,
          now,
        ]
      );

      await this.execRun(
        `INSERT INTO workspaces (user_id, version, state_json, updated_at)
         VALUES ($1, $2, $3, $4)`,
        [input.id, input.initialWorkspace.version, JSON.stringify(input.initialWorkspace), now]
      );

      await this.execRun(
        `INSERT INTO billing_subscriptions (user_id, plan, status, gateway, payment_method, trial_ends_at, external_id, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          input.id,
          plan,
          billingStatus,
          'local-preview',
          null,
          null,
          null,
          now,
        ]
      );
    });

    return {
      ...input,
      email: normalizedEmail,
      createdAt: now,
      updatedAt: now,
    };
  }

  async updateUserPassword(
    userId: string,
    passwordHash: string,
    passwordSalt: string
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.execRun(
      `UPDATE users SET password_hash = $1, password_salt = $2, updated_at = $3 WHERE id = $4`,
      [passwordHash, passwordSalt, now, userId]
    );
  }

  async createSession(input: {
    id: string;
    userId: string;
    tokenHash: string;
    rememberMe: boolean;
    expiresAt: string;
  }): Promise<void> {
    const now = new Date().toISOString();
    await this.execRun(
      `INSERT INTO sessions (id, user_id, token_hash, remember_me, expires_at, created_at, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        input.id,
        input.userId,
        input.tokenHash,
        input.rememberMe ? 1 : 0,
        input.expiresAt,
        now,
        now,
      ]
    );
  }

  async findActiveSessionWithUser(
    tokenHash: string,
    nowIso: string = new Date().toISOString()
  ): Promise<{ session: DbSessionRow; user: DbUserRow } | null> {
    const rows = await this.execQuery(
      `SELECT
         s.id AS s_id,
         s.user_id AS s_user_id,
         s.token_hash AS s_token_hash,
         s.remember_me AS s_remember_me,
         s.expires_at AS s_expires_at,
         s.created_at AS s_created_at,
         s.last_seen_at AS s_last_seen_at,
         u.id AS id,
         u.name AS name,
         u.email AS email,
         u.role_label AS role_label,
         u.password_hash AS password_hash,
         u.password_salt AS password_salt,
         u.is_demo AS is_demo,
         u.created_at AS created_at,
         u.updated_at AS updated_at
       FROM sessions s
       INNER JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > $2
       LIMIT 1`,
      [tokenHash, nowIso]
    );

    const row = rows[0];
    if (!row) return null;

    return {
      session: {
        id: String(row.s_id),
        userId: String(row.s_user_id),
        tokenHash: String(row.s_token_hash),
        rememberMe: Number(row.s_remember_me) === 1 || row.s_remember_me === true,
        expiresAt: String(row.s_expires_at),
        createdAt: String(row.s_created_at),
        lastSeenAt: String(row.s_last_seen_at),
      },
      user: mapUserRow(row),
    };
  }

  async touchSession(sessionId: string, nowIso: string = new Date().toISOString()): Promise<void> {
    await this.execRun(`UPDATE sessions SET last_seen_at = $1 WHERE id = $2`, [nowIso, sessionId]);
  }

  async deleteSessionByHash(tokenHash: string): Promise<void> {
    await this.execRun(`DELETE FROM sessions WHERE token_hash = $1`, [tokenHash]);
  }

  async deleteUserSessions(userId: string): Promise<void> {
    await this.execRun(`DELETE FROM sessions WHERE user_id = $1`, [userId]);
  }

  async createPasswordResetToken(input: {
    id: string;
    userId: string;
    tokenHash: string;
    expiresAt: string;
  }): Promise<void> {
    const now = new Date().toISOString();
    await this.execRun(
      `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, used_at, created_at)
       VALUES ($1, $2, $3, $4, NULL, $5)`,
      [input.id, input.userId, input.tokenHash, input.expiresAt, now]
    );
  }

  async consumePasswordResetToken(
    tokenHash: string,
    nowIso: string = new Date().toISOString()
  ): Promise<DbPasswordResetRow | null> {
    let consumed: DbPasswordResetRow | null = null;

    await this.execTransaction(async () => {
      const rows = await this.execQuery(
        `SELECT id, user_id, token_hash, expires_at, used_at, created_at
         FROM password_reset_tokens
         WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2
         LIMIT 1`,
        [tokenHash, nowIso]
      );
      const row = rows[0];
      if (!row) return;

      await this.execRun(
        `UPDATE password_reset_tokens SET used_at = $1 WHERE id = $2 AND used_at IS NULL`,
        [nowIso, String(row.id)]
      );

      consumed = {
        id: String(row.id),
        userId: String(row.user_id),
        tokenHash: String(row.token_hash),
        expiresAt: String(row.expires_at),
        usedAt: nowIso,
        createdAt: String(row.created_at),
      };
    });

    return consumed;
  }

  async getWorkspaceByUserId(userId: string): Promise<DbWorkspaceRow | null> {
    const rows = await this.execQuery(
      `SELECT user_id, version, state_json, updated_at FROM workspaces WHERE user_id = $1 LIMIT 1`,
      [userId]
    );
    const row = rows[0];
    if (!row) return null;

    const parsedState = JSON.parse(String(row.state_json)) as WorkspaceState;
    return {
      userId: String(row.user_id),
      version: Number(row.version),
      state: parsedState,
      updatedAt: String(row.updated_at),
    };
  }

  async upsertWorkspace(userId: string, state: WorkspaceState): Promise<DbWorkspaceRow> {
    const now = new Date().toISOString();
    const stateJson = JSON.stringify(state);
    await this.execRun(
      `INSERT INTO workspaces (user_id, version, state_json, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO UPDATE SET
         version = excluded.version,
         state_json = excluded.state_json,
         updated_at = excluded.updated_at`,
      [userId, state.version, stateJson, now]
    );
    return {
      userId,
      version: state.version,
      state,
      updatedAt: now,
    };
  }

  async getBillingSubscription(userId: string): Promise<DbBillingRow | null> {
    const rows = await this.execQuery(
      `SELECT user_id, plan, status, gateway, payment_method, trial_ends_at, external_id, updated_at
       FROM billing_subscriptions WHERE user_id = $1 LIMIT 1`,
      [userId]
    );
    return rows[0] ? mapBillingRow(rows[0]) : null;
  }

  async upsertBillingSubscription(
    input: Omit<DbBillingRow, 'updatedAt'>
  ): Promise<DbBillingRow> {
    const now = new Date().toISOString();
    await this.execRun(
      `INSERT INTO billing_subscriptions (user_id, plan, status, gateway, payment_method, trial_ends_at, external_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (user_id) DO UPDATE SET
         plan = excluded.plan,
         status = excluded.status,
         gateway = excluded.gateway,
         payment_method = excluded.payment_method,
         trial_ends_at = excluded.trial_ends_at,
         external_id = excluded.external_id,
         updated_at = excluded.updated_at`,
      [
        input.userId,
        input.plan,
        input.status,
        input.gateway,
        input.paymentMethod,
        input.trialEndsAt,
        input.externalId,
        now,
      ]
    );
    return {
      ...input,
      updatedAt: now,
    };
  }

  async recordAuditEvent(input: {
    userId?: string | null;
    eventType: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    const id = `aud_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    await this.execRun(
      `INSERT INTO audit_events (id, user_id, event_type, metadata_json, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        id,
        input.userId ?? null,
        input.eventType,
        input.metadata ? JSON.stringify(input.metadata) : null,
        now,
      ]
    );
  }
}

export class SqliteDatabaseClient extends SqlQueryAdapter implements DatabaseClient {
  private readonly db: DatabaseSync;
  private initialized = false;

  constructor(private readonly dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    const db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL;');
    }
    db.exec('PRAGMA foreign_keys = ON;');

    super(
      'sqlite',
      async (sql, params = []) => {
        const compiled = toSqliteQuery(sql, params);
        const stmt = db.prepare(compiled.sql);
        return stmt.all(...compiled.params) as Array<Record<string, unknown>>;
      },
      async (sql, params = []) => {
        const compiled = toSqliteQuery(sql, params);
        const stmt = db.prepare(compiled.sql);
        stmt.run(...compiled.params);
      },
      async (fn) => {
        db.exec('BEGIN IMMEDIATE');
        try {
          await fn();
          db.exec('COMMIT');
        } catch (err) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // ignore rollback error
          }
          throw err;
        }
      }
    );

    this.db = db;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await this.runMigrations();
    this.initialized = true;
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

export class PostgresDatabaseClient extends SqlQueryAdapter implements DatabaseClient {
  private readonly pool: pg.Pool;
  private initialized = false;

  constructor(connectionString: string) {
    const useSsl =
      process.env.PGSSL === 'true' ||
      /sslmode=(require|verify-ca|verify-full)/i.test(connectionString);

    const pool = new pg.Pool({
      connectionString,
      ssl: useSsl ? { rejectUnauthorized: false } : undefined,
      max: 10,
      idleTimeoutMillis: 30_000,
    });

    super(
      'postgres',
      async (sql, params = []) => {
        const res = await pool.query(sql, params);
        return res.rows as Array<Record<string, unknown>>;
      },
      async (sql, params = []) => {
        await pool.query(sql, params);
      },
      async (fn) => {
        // Serializado por pool simples na camada de migração/consumo
        await pool.query('BEGIN');
        try {
          await fn();
          await pool.query('COMMIT');
        } catch (err) {
          await pool.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      }
    );

    this.pool = pool;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await this.runMigrations();
    this.initialized = true;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

async function hashScryptForSeed(password: string): Promise<{ salt: string; hash: string }> {
  const salt = randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return { salt, hash: derived.toString('hex') };
}

export async function bootstrapDemoUsersAndWorkspaces(db: DatabaseClient): Promise<void> {
  const seeds = [
    {
      id: 'demo-lucas',
      name: 'Lucas Gabriel',
      email: 'lucas.gabriel@email.com',
      roleLabel: 'Estagiário de Tecnologia • Desconectado Impulsivo',
      buildWorkspace: () => createLucasDemoWorkspace(),
    },
    {
      id: 'demo-beatriz',
      name: 'Beatriz Souza',
      email: 'beatriz.souza@email.com',
      roleLabel: 'Analista de Produto • Planejadora',
      buildWorkspace: () => createBeatrizDemoWorkspace(),
    },
  ];

  for (const seed of seeds) {
    const existing = await db.findUserByEmail(seed.email);
    if (!existing) {
      const { salt, hash } = await hashScryptForSeed('teto@2026');
      await db.createUser({
        id: seed.id,
        name: seed.name,
        email: seed.email,
        roleLabel: seed.roleLabel,
        passwordHash: hash,
        passwordSalt: salt,
        isDemo: true,
        initialWorkspace: seed.buildWorkspace(),
      });
    } else {
      const ws = await db.getWorkspaceByUserId(existing.id);
      if (!ws) {
        await db.upsertWorkspace(existing.id, seed.buildWorkspace());
      }
      const billing = await db.getBillingSubscription(existing.id);
      if (!billing) {
        const wsState = ws?.state ?? seed.buildWorkspace();
        const plan = wsState.profile.plan === 'premium' ? 'premium' : 'free';
        await db.upsertBillingSubscription({
          userId: existing.id,
          plan,
          status: plan === 'premium' ? 'preview_demo' : 'free',
          gateway: 'local-preview',
          paymentMethod: null,
          trialEndsAt: null,
          externalId: null,
        });
      }
    }
  }
}

export function createDatabaseClientFromEnv(options?: {
  database?: DatabaseClient;
  sqlitePath?: string;
}): DatabaseClient {
  if (options?.database) {
    return options.database;
  }
  if (options?.sqlitePath) {
    return new SqliteDatabaseClient(options.sqlitePath);
  }
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (databaseUrl) {
    return new PostgresDatabaseClient(databaseUrl);
  }
  if (process.env.NODE_TEST_CONTEXT) {
    return new SqliteDatabaseClient(':memory:');
  }
  const envSqlite = process.env.SQLITE_PATH?.trim();
  const targetPath = envSqlite
    ? path.resolve(process.cwd(), envSqlite)
    : path.resolve(process.cwd(), '.data', 'teto.db');
  return new SqliteDatabaseClient(targetPath);
}
