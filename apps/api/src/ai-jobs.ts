import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { transaction } from './db.js';
import { AiError, chat, configFields, embed, parseTags } from './ai-provider.js';
import type { AiConfig, ArticleText } from './ai-provider.js';

export type JobKind = 'summary' | 'tags' | 'embedding';
type Target = { tenantId: string; itemId: string; kind: JobKind; token: string };
type Claim = Target & { automatic: boolean; attempts: number };
type Article = ArticleText & { status: string; location: string };
type Result = { summary: string } | { tags: string[] } | { vector: string };
export type ItemAi = { summary: string | null; tags: string[]; pending?: boolean };

type Reader = Pick<Pool, 'query'>;
const maxAttempts = 3;
const leaseMs = 90_000;
const targetWhere = 'tenant_id = $1 AND item_id = $2 AND kind = $3';
const claimWhere = targetWhere + ' AND lease_token = $4';
const targetParams = ({ tenantId, itemId, kind, token }: Target) => [tenantId, itemId, kind, token];
const readArticle = async (db: Reader, tenantId: string, itemId: string, lock = false) => {
  const { rows: [item] } = await db.query<Article>(
    'SELECT status, location, left(title, 1000) AS title, left(ai_markdown(items), 16000) AS markdown ' +
    'FROM items WHERE tenant_id = $1 AND id = $2' + (lock ? ' FOR NO KEY UPDATE' : ''), [tenantId, itemId],
  );
  return item;
};

export async function readAi(db: Reader, tenantId: string, itemId: string) {
  const { rows: [result] } = await db.query<ItemAi>(
    "SELECT r.summary, COALESCE(r.suggested_tags, '{}') AS tags, " +
    'EXISTS (SELECT FROM ai_jobs j WHERE j.tenant_id = i.tenant_id AND j.item_id = i.id ' +
    "AND j.automatic AND j.kind IN ('summary', 'tags')) AS pending FROM items i " +
    'LEFT JOIN ai_item_results r ON r.tenant_id = i.tenant_id AND r.item_id = i.id ' +
    'WHERE i.tenant_id = $1 AND i.id = $2', [tenantId, itemId],
  );
  if (!result) return null;
  return result.pending ? result : { summary: result.summary, tags: result.tags };
}

export async function readConfig(db: Reader, tenantId: string) {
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
  if (job.kind === 'embedding') return article.location !== 'feed' && !!config.embeddingModel;
  return !job.automatic || (article.location === 'inbox' && (job.kind === 'summary' ? config.autoSummarize : config.autoTag));
}

async function generate(job: Claim, article: ArticleText, config: AiConfig): Promise<Result> {
  const { tenantId, kind } = job;
  if (kind === 'embedding') return { vector: await embed(tenantId, config, article.title + '\n\n' + article.markdown) };
  if (kind === 'summary') return { summary: await chat(tenantId, config, article, 'summary') };
  return { tags: parseTags(await chat(tenantId, config, article, 'tags')) };
}

async function complete(db: Pool, job: Claim, config: AiConfig, result: Result) {
  return transaction(db, async (client) => {
    const item = await readArticle(client, job.tenantId, job.itemId, true);
    if (!item) return false;
    await client.query('SELECT 1 FROM tenants WHERE tenant_id = $1 FOR SHARE', [job.tenantId]);
    const current = await readConfig(client, job.tenantId);
    if (!current || current.revision !== config.revision) return false;
    const { rowCount } = await client.query('DELETE FROM ai_jobs WHERE ' + claimWhere + ' AND lease_until > now()', targetParams(job));
    if (!rowCount) return false;
    const [column, value] = 'summary' in result ? ['summary', result.summary]
      : 'tags' in result ? ['suggested_tags', result.tags] : ['embedding', result.vector];
    if (column === 'embedding') {
      await client.query(
        'INSERT INTO ai_item_results (tenant_id, item_id, embedding, embedding_revision) VALUES ($1, $2, $3::public.vector, $4) ' +
        'ON CONFLICT (tenant_id, item_id) DO UPDATE SET embedding = EXCLUDED.embedding, embedding_revision = EXCLUDED.embedding_revision',
        [job.tenantId, job.itemId, value, config.embeddingRevision],
      );
    } else {
      await client.query(
        'INSERT INTO ai_item_results (tenant_id, item_id, ' + column + ') VALUES ($1, $2, $3) ' +
        'ON CONFLICT (tenant_id, item_id) DO UPDATE SET ' + column + ' = EXCLUDED.' + column,
        [job.tenantId, job.itemId, value],
      );
    }
    return true;
  });
}

async function discard(db: Pool, job: Claim, retry: boolean, superseded = false) {
  if (job.automatic && (superseded || (retry && job.attempts < maxAttempts))) {
    await db.query(
      "UPDATE ai_jobs SET lease_token = NULL, lease_until = NULL, available_at = now() + $5 * interval '1 second', " +
      'attempts = CASE WHEN $6::boolean THEN 0 ELSE attempts END WHERE ' + claimWhere,
      [...targetParams(job), superseded ? 0 : 2 ** job.attempts, superseded],
    );
  } else {
    await db.query('DELETE FROM ai_jobs WHERE ' + claimWhere, targetParams(job));
  }
}

export async function manualAi(db: Pool, tenantId: string, itemId: string, kind: 'summary' | 'tags', force = false) {
  const job: Claim = { tenantId, itemId, kind, token: randomUUID(), automatic: false, attempts: 1 };
  const planned = await transaction(db, async (client) => {
    const item = requireArticle(await readArticle(client, tenantId, itemId, true));
    const { rows: [cached] } = await client.query<{ summary: string | null; tags: string[] | null }>(
      'SELECT summary, suggested_tags AS tags FROM ai_item_results WHERE tenant_id = $1 AND item_id = $2', [tenantId, itemId],
    );
    if (kind === 'summary' && !force && cached?.summary != null) return { result: { summary: cached.summary } };
    if (kind === 'tags' && cached?.tags != null) return { result: { tags: cached.tags } };
    await client.query('SELECT 1 FROM tenants WHERE tenant_id = $1 FOR SHARE', [tenantId]);
    const config = requireConfig(await readConfig(client, tenantId));
    const { rows: [claim] } = await client.query<{ automatic: boolean; attempts: number }>(
      'INSERT INTO ai_jobs (tenant_id, item_id, kind, automatic, attempts, lease_token, lease_until) ' +
      "VALUES ($1, $2, $3, false, 1, $4, now() + $5 * interval '1 millisecond') " +
      'ON CONFLICT (tenant_id, item_id, kind) DO UPDATE SET lease_token = EXCLUDED.lease_token, lease_until = EXCLUDED.lease_until, ' +
      'attempts = CASE WHEN ai_jobs.automatic THEN ai_jobs.attempts + 1 ELSE 1 END ' +
      'WHERE ai_jobs.lease_until IS NULL OR ai_jobs.lease_until <= now() RETURNING automatic, attempts',
      [...targetParams(job), leaseMs],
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
    await discard(db, job, error instanceof AiError && error.retry);
    throw error;
  }
  if (!await complete(db, job, planned.config, result)) {
    await discard(db, job, false, true);
    throw new AiError('Item or AI settings changed during generation', 409);
  }
  return result;
}

export async function askAi(db: Pool, tenantId: string, itemId: string, question: string) {
  const item = requireArticle(await readArticle(db, tenantId, itemId));
  const config = requireConfig(await readConfig(db, tenantId));
  return chat(tenantId, config, item, 'ask', question);
}

export async function workAi(db: Pool): Promise<boolean> {
  const token = randomUUID();
  const { rows: [job] } = await db.query<Claim>(
    'WITH candidate AS (SELECT tenant_id, item_id, kind FROM ai_jobs ' +
    'WHERE automatic AND available_at <= now() AND (lease_until IS NULL OR lease_until <= now()) ' +
    'ORDER BY available_at, tenant_id, item_id, kind LIMIT 1 FOR UPDATE SKIP LOCKED) ' +
    "UPDATE ai_jobs j SET lease_token = $1, lease_until = now() + $2 * interval '1 millisecond', attempts = j.attempts + 1 " +
    'FROM candidate c WHERE (j.tenant_id, j.item_id, j.kind) = (c.tenant_id, c.item_id, c.kind) ' +
    'RETURNING j.tenant_id AS "tenantId", j.item_id AS "itemId", j.kind, j.automatic, j.attempts, j.lease_token AS token',
    [token, leaseMs],
  );
  if (!job) return false;

  const config = await readConfig(db, job.tenantId);
  const item = await readArticle(db, job.tenantId, job.itemId);
  if (!item || !config?.baseUrl || item.status !== 'ready' || !item.markdown.trim() || !enabled(job, item, config) || job.attempts > maxAttempts) {
    await discard(db, job, false);
    return true;
  }
  const { rowCount } = await db.query(
    'SELECT 1 FROM ai_jobs WHERE ' + claimWhere + ' AND lease_until > now() ' +
    'AND EXISTS (SELECT FROM ai_configs WHERE tenant_id = $1 AND revision = $5)',
    [...targetParams(job), config.revision],
  );
  if (!rowCount) {
    await discard(db, job, false, true);
    return true;
  }
  let result: Result;
  try {
    result = await generate(job, item, config);
  } catch (error) {
    if (!(error instanceof AiError)) throw error;
    await discard(db, job, error.retry);
    return true;
  }
  if (!await complete(db, job, config, result)) await discard(db, job, false, true);
  return true;
}
