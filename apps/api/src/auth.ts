import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import { type Database, transaction } from './db.js';

export type AuthConfig = {
  singleUser: boolean;
  autoLogin: boolean;
  allowSignup: boolean;
};
export type Scope = 'read_only' | 'read_write';
export type Member = { tenantId: string; userId: string; email: string };
export type Actor =
  | (Member & { kind: 'member' })
  | { kind: 'token'; tenantId: string; scope: Scope };

type Credentials = z.infer<typeof credentials>;
type TokenSummary = { id: string; name: string; scope: Scope; createdAt: Date };

const scryptAsync = promisify(scrypt);
const dummySalt = Buffer.alloc(16);
const dummyHash = Buffer.alloc(64);
const sessionPattern = /^[A-Za-z0-9_-]{43}$/;
const patPattern = /^snatch_[A-Za-z0-9_-]{43}$/;
export const sessionLifetime = 30 * 24 * 60 * 60;
export const credentials = z.object({
  email: z.string().trim().toLowerCase().max(254).email(),
  password: z.string().min(1).max(1024),
});
export const signupEnabled = (config: AuthConfig) => !config.singleUser && config.allowSignup;

const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');
const newSecret = () => randomBytes(32).toString('base64url');

async function passwordHash(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 64) as Buffer;
  return salt.toString('hex') + ':' + hash.toString('hex');
}

async function verifyPassword(password: string, stored?: string): Promise<boolean> {
  const [salt, hash] = stored?.split(':') ?? [];
  const expected = hash ? Buffer.from(hash, 'hex') : dummyHash;
  const actual = await scryptAsync(password, salt ? Buffer.from(salt, 'hex') : dummySalt, 64) as Buffer;
  return timingSafeEqual(actual, expected) && stored !== undefined;
}

async function insertAccount(client: Pick<Database, 'query'>, email: string, hash: string): Promise<Member | null> {
  const tenantId = randomUUID();
  const userId = randomUUID();
  await client.query('INSERT INTO tenants (tenant_id) VALUES ($1)', [tenantId]);
  const { rowCount } = await client.query(
    'INSERT INTO users (id, tenant_id, email, password_hash) VALUES ($1, $2, $3, $4) ' +
    'ON CONFLICT (email) DO NOTHING',
    [userId, tenantId, email, hash],
  );
  if (!rowCount) {
    await client.query('DELETE FROM tenants WHERE tenant_id = $1', [tenantId]);
    return null;
  }
  await client.query('INSERT INTO tenant_members (tenant_id, user_id) VALUES ($1, $2)', [tenantId, userId]);
  return { tenantId, userId, email };
}

export async function seedAdmin(db: Database, input: { email?: string; password?: string }): Promise<void> {
  if ((await db.query('SELECT 1 FROM single_user_admin')).rowCount) return;
  const parsed = credentials.safeParse(input);
  if (!parsed.success) throw new Error('Set valid ADMIN_EMAIL and ADMIN_PASSWORD to seed the single-user account');
  const { email, password } = parsed.data;
  const hash = await passwordHash(password);
  await transaction(db, async (client) => {
    if ((await client.query('SELECT 1 FROM single_user_admin')).rowCount) return;
    const account = await insertAccount(client, email, hash);
    if (!account) throw new Error('ADMIN_EMAIL is already registered as a multi-tenant account');
    await client.query('INSERT INTO single_user_admin (tenant_id, user_id) VALUES ($1, $2)', [account.tenantId, account.userId]);
  });
}

export async function signup(db: Database, { email, password }: Credentials): Promise<Member | null> {
  const hash = await passwordHash(password);
  return transaction(db, (client) => insertAccount(client, email, hash));
}

const memberFields = 'm.tenant_id AS "tenantId", u.id AS "userId", u.email';
const isAdmin = 'EXISTS (SELECT 1 FROM single_user_admin a WHERE a.tenant_id = m.tenant_id AND a.user_id = m.user_id)';

export async function login(db: Database, config: AuthConfig, { email, password }: Credentials): Promise<Member | null> {
  const { rows: [record] } = await db.query<Member & { passwordHash: string }>(
    'SELECT ' + memberFields + ', u.password_hash AS "passwordHash" ' +
    'FROM users u JOIN tenant_members m ON m.user_id = u.id AND m.tenant_id = u.tenant_id ' +
    'WHERE u.email = $1 AND (NOT $2 OR ' + isAdmin + ')',
    [email, config.singleUser],
  );
  if (!(await verifyPassword(password, record?.passwordHash)) || !record) return null;
  return { tenantId: record.tenantId, userId: record.userId, email: record.email };
}

export async function createSession(db: Database, { tenantId, userId }: Member): Promise<string> {
  const token = newSecret();
  await db.query('DELETE FROM sessions WHERE expires_at <= now()');
  await db.query(
    "INSERT INTO sessions (token_hash, tenant_id, user_id, expires_at) VALUES ($1, $2, $3, $4)",
    [digest(token), tenantId, userId, new Date(Date.now() + sessionLifetime * 1000)],
  );
  return token;
}

export async function revokeSession(db: Database, token?: string): Promise<void> {
  if (!token || !sessionPattern.test(token)) return;
  await db.query('DELETE FROM sessions WHERE token_hash = $1', [digest(token)]);
}

export async function authenticate(db: Database, config: AuthConfig, authorization?: string, session?: string): Promise<Actor | null> {
  if (authorization !== undefined) {
    const token = /^Bearer (\S+)$/i.exec(authorization)?.[1];
    if (!token || !patPattern.test(token)) return null;
    const { rows: [record] } = await db.query<{ tenantId: string; scope: Scope }>(
      'SELECT p.tenant_id AS "tenantId", p.scope FROM personal_access_tokens p WHERE p.token_hash = $1 ' +
      'AND (NOT $2 OR EXISTS (SELECT 1 FROM single_user_admin a WHERE a.tenant_id = p.tenant_id))',
      [digest(token), config.singleUser],
    );
    return record ? { kind: 'token', ...record } : null;
  }

  if (session && sessionPattern.test(session)) {
    const { rows: [record] } = await db.query<Member>(
      'SELECT ' + memberFields + ' FROM sessions s ' +
      'JOIN tenant_members m ON m.tenant_id = s.tenant_id AND m.user_id = s.user_id ' +
      'JOIN users u ON u.id = m.user_id WHERE s.token_hash = $1 AND s.expires_at > now() ' +
      'AND (NOT $2 OR ' + isAdmin + ')',
      [digest(session), config.singleUser],
    );
    if (record) return { kind: 'member', ...record };
  }

  if (!(config.singleUser && config.autoLogin)) return null;
  const { rows: [record] } = await db.query<Member>(
    'SELECT a.tenant_id AS "tenantId", a.user_id AS "userId", u.email ' +
    'FROM single_user_admin a JOIN users u ON u.id = a.user_id',
  );
  return record ? { kind: 'member', ...record } : null;
}

const tokenFields = 'id, name, scope, created_at AS "createdAt"';

export async function listTokens(db: Database, tenantId: string): Promise<TokenSummary[]> {
  const { rows } = await db.query<TokenSummary>(
    'SELECT ' + tokenFields + ' FROM personal_access_tokens WHERE tenant_id = $1 ORDER BY created_at DESC, id DESC',
    [tenantId],
  );
  return rows;
}

export async function createToken(db: Database, tenantId: string, name: string, scope: Scope) {
  const id = randomUUID();
  const token = 'snatch_' + newSecret();
  const { rows } = await db.query<TokenSummary>(
    'INSERT INTO personal_access_tokens (tenant_id, id, name, scope, token_hash) VALUES ($1, $2, $3, $4, $5) RETURNING ' + tokenFields,
    [tenantId, id, name, scope, digest(token)],
  );
  return { ...rows[0]!, token };
}

export async function revokeToken(db: Database, tenantId: string, id: string): Promise<boolean> {
  const { rowCount } = await db.query('DELETE FROM personal_access_tokens WHERE tenant_id = $1 AND id = $2', [tenantId, id]);
  return rowCount === 1;
}
