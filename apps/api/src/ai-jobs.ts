import { randomUUID } from 'node:crypto';
import { transaction, type Database } from './db.js';
import { AiError, chat, configFields, parseTags } from './ai-provider.js';
import type { AiConfig, ArticleText } from './ai-provider.js';

export type JobKind = 'summary' | 'tags';
type Target = { tenantId: string; itemId: string; kind: JobKind; token: string };
type Claim = Target & { automatic: boolean; attempts: number };
type Article = ArticleText & { status: string; location: string };
type Result = { summary: string } | { tags: string[] };
type Disposition = 'drop' | 'retry' | 'superseded';
export type AiJobQueue = {
  claim: () => Promise<Claim | null>;
  complete: (job: Claim, revision: string, result: Result) => Promise<boolean>;
  discard: (job: Claim, disposition: Disposition) => Promise<void>;
};
export type ItemAi = { summary: string | null; tags: string[]; pending?: boolean };

const maxAttempts = 3;
const leaseSeconds = 90;
const targetWhere = 'tenant_id = $1 AND item_id = $2 AND kind = $3';
const claimWhere = targetWhere + ' AND lease_token = $4';
const currentClaim = claimWhere + ' AND lease_until > now() ' +
  'AND EXISTS (SELECT 1 FROM ai_configs WHERE tenant_id = $1 AND revision = $5)';
const due = 'automatic AND available_at <= now() AND (lease_until IS NULL OR lease_until <= now())';
const targetParams = ({ tenantId, itemId, kind, token }: Target) => [tenantId, itemId, kind, token];
const readArticle = async (db: Database, tenantId: string, itemId: string) => {
  const { rows: [item] } = await db.query<Article>(
    'SELECT status, location, substr(title, 1, 1000) AS title, substr(ai_markdown, 1, 16000) AS markdown ' +
    'FROM items WHERE tenant_id = $1 AND id = $2', [tenantId, itemId],
  );
  return item;
};

export async function readAi(db: Database, tenantId: string, itemId: string): Promise<ItemAi | null> {
  const { rows: [result] } = await db.query<{ summary: string | null; suggested_tags: string[] | null; pending: number }>(
    'SELECT r.summary, r.suggested_tags, ' +
    'EXISTS (SELECT 1 FROM ai_jobs j WHERE j.tenant_id = i.tenant_id AND j.item_id = i.id AND j.automatic) AS pending ' +
    'FROM items i ' +
    'LEFT JOIN ai_item_results r ON r.tenant_id = i.tenant_id AND r.item_id = i.id ' +
    'WHERE i.tenant_id = $1 AND i.id = $2', [tenantId, itemId],
  );
  if (!result) return null;
  const state = { summary: result.summary, tags: result.suggested_tags ?? [] };
  return result.pending ? { ...state, pending: true } : state;
}

export async function readConfig(db: Database, tenantId: string) {
  const { rows: [config] } = await db.query<AiConfig>(
    'SELECT ' + configFields + ' FROM ai_configs WHERE tenant_id = $1', [tenantId],
  );
  return config;
}

function requireArticle(item: Article | undefined): Article {
  if (!item) throw new AiError('Item not found', 404);
  if (item.status !== 'ready' || !item.markdown.trim()) throw new AiError('Item has no ready text', 409);
  return item;
}

function requireConfig(config: AiConfig | undefined): AiConfig {
  if (!config?.baseUrl || !config.chatModel) throw new AiError('AI provider is not configured', 409);
  return config;
}

function enabled(job: Claim, article: Article, config: AiConfig) {
  return article.location === 'inbox' && (job.kind === 'summary' ? config.autoSummarize : config.autoTag);
}

async function generate(job: Claim, article: ArticleText, config: AiConfig): Promise<Result> {
  const { tenantId, kind } = job;
  if (kind === 'summary') return { summary: await chat(tenantId, config, article, 'summary') };
  return { tags: parseTags(await chat(tenantId, config, article, 'tags')) };
}

async function complete(db: Database, job: Claim, revision: string, result: Result) {
  return transaction(db, async (client) => {
    const { rowCount } = await client.query('DELETE FROM ai_jobs WHERE ' + currentClaim, [...targetParams(job), revision]);
    if (!rowCount) return false;
    const [column, value] = 'summary' in result ? ['summary', result.summary] : ['suggested_tags', result.tags];
    await client.query(
      'INSERT INTO ai_item_results (tenant_id, item_id, ' + column + ') VALUES ($1, $2, $3) ' +
      'ON CONFLICT (tenant_id, item_id) DO UPDATE SET ' + column + ' = EXCLUDED.' + column,
      [job.tenantId, job.itemId, value],
    );
    return true;
  });
}

async function discard(db: Database, job: Claim, disposition: Disposition) {
  const superseded = disposition === 'superseded';
  if (job.automatic && (superseded || (disposition === 'retry' && job.attempts < maxAttempts))) {
    await db.query(
      'UPDATE ai_jobs SET lease_token = NULL, lease_until = NULL, ' +
      "available_at = strftime('%Y-%m-%dT%H:%M:%f000Z', now(), $5 || ' seconds'), " +
      'attempts = CASE WHEN $6 THEN 0 ELSE attempts END WHERE ' + claimWhere,
      [...targetParams(job), superseded ? 0 : 2 ** job.attempts, superseded],
    );
  } else {
    await db.query('DELETE FROM ai_jobs WHERE ' + claimWhere, targetParams(job));
  }
}

const failureDisposition = (error: unknown) => error instanceof AiError && error.retry ? 'retry' : 'drop';

export async function manualAi(db: Database, tenantId: string, itemId: string, kind: JobKind, force = false) {
  const job: Claim = { tenantId, itemId, kind, token: randomUUID(), automatic: false, attempts: 1 };
  const planned = await transaction(db, async (client) => {
    const item = requireArticle(await readArticle(client, tenantId, itemId));
    const { rows: [cached] } = await client.query<{ summary: string | null; tags: string[] | null }>(
      'SELECT summary, suggested_tags AS tags FROM ai_item_results WHERE tenant_id = $1 AND item_id = $2', [tenantId, itemId],
    );
    if (kind === 'summary' && !force && cached?.summary != null) return { result: { summary: cached.summary } };
    if (kind === 'tags' && cached?.tags != null) return { result: { tags: cached.tags } };
    const config = requireConfig(await readConfig(client, tenantId));
    const { rows: [claim] } = await client.query<{ automatic: boolean; attempts: number }>(
      'INSERT INTO ai_jobs (tenant_id, item_id, kind, automatic, attempts, lease_token, lease_until) ' +
      "VALUES ($1, $2, $3, false, 1, $4, strftime('%Y-%m-%dT%H:%M:%f000Z', now(), $5 || ' seconds')) " +
      'ON CONFLICT (tenant_id, item_id, kind) DO UPDATE SET lease_token = EXCLUDED.lease_token, lease_until = EXCLUDED.lease_until, ' +
      'attempts = CASE WHEN ai_jobs.automatic THEN ai_jobs.attempts + 1 ELSE 1 END ' +
      'WHERE ai_jobs.lease_until IS NULL OR ai_jobs.lease_until <= now() RETURNING automatic, attempts',
      [...targetParams(job), leaseSeconds],
    );
    if (!claim) throw new AiError('AI request already in progress', 409);
    Object.assign(job, claim);
    return { item, config };
  });
  if (planned.result) return planned.result;
  let result: Result;
  try {
    result = await generate(job, planned.item, planned.config);
  } catch (error) {
    await discard(db, job, failureDisposition(error));
    throw error;
  }
  if (!await complete(db, job, planned.config.revision, result)) {
    await discard(db, job, 'superseded');
    throw new AiError('Item or AI settings changed during generation', 409);
  }
  return result;
}

export async function askAi(db: Database, tenantId: string, itemId: string, question: string) {
  const item = requireArticle(await readArticle(db, tenantId, itemId));
  const config = requireConfig(await readConfig(db, tenantId));
  return chat(tenantId, config, item, 'ask', question);
}

export async function hasDueAiJob(db: Database) {
  const { rowCount } = await db.query('SELECT 1 FROM ai_jobs WHERE ' + due + ' LIMIT 1');
  return rowCount > 0;
}

async function claimAiJob(db: Database): Promise<Claim | null> {
  const token = randomUUID();
  const { rows: [job] } = await db.query<Claim>(
    "UPDATE ai_jobs SET lease_token = $1, lease_until = strftime('%Y-%m-%dT%H:%M:%f000Z', now(), $2 || ' seconds'), " +
    'attempts = attempts + 1 WHERE (tenant_id, item_id, kind) = (SELECT tenant_id, item_id, kind FROM ai_jobs ' +
    'WHERE ' + due + ' ' +
    'ORDER BY available_at, tenant_id, item_id, kind LIMIT 1) ' +
    'RETURNING tenant_id AS "tenantId", item_id AS "itemId", kind, automatic, attempts, lease_token AS token',
    [token, leaseSeconds],
  );
  return job ?? null;
}

export async function workAi(db: Database, queue: AiJobQueue = {
  claim: () => claimAiJob(db),
  complete: (job, revision, result) => complete(db, job, revision, result),
  discard: (job, disposition) => discard(db, job, disposition),
}): Promise<boolean> {
  const job = await queue.claim();
  if (!job) return false;

  const config = await readConfig(db, job.tenantId);
  const item = await readArticle(db, job.tenantId, job.itemId);
  if (!item || !config?.baseUrl || item.status !== 'ready' || !item.markdown.trim() || !enabled(job, item, config) || job.attempts > maxAttempts) {
    await queue.discard(job, 'drop');
    return true;
  }
  const { rowCount } = await db.query(
    'SELECT 1 FROM ai_jobs WHERE ' + currentClaim,
    [...targetParams(job), config.revision],
  );
  if (!rowCount) {
    await queue.discard(job, 'superseded');
    return true;
  }
  let result: Result;
  try {
    result = await generate(job, item, config);
  } catch (error) {
    if (!(error instanceof AiError)) throw error;
    await queue.discard(job, failureDisposition(error));
    return true;
  }
  if (!await queue.complete(job, config.revision, result)) await queue.discard(job, 'superseded');
  return true;
}
