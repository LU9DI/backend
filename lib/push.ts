/**
 * Web Push (PWA) — VAPID.
 *
 * Env:
 *   VAPID_PUBLIC_KEY=
 *   VAPID_PRIVATE_KEY=
 *   VAPID_SUBJECT=mailto:admin@filtraai.com
 *
 * Gerar: npx web-push generate-vapid-keys
 */
import webpush from 'web-push';
import type { Database } from 'sqlite';
import crypto from 'crypto';
import { pushEndpointAllowed } from './securityGuards.js';

let configured = false;

const APP_URL = (
  process.env.APP_URL ||
  process.env.FRONTEND_URL ||
  'https://filtraai.com'
).replace(/\/$/, '');

function cleanKey(v?: string | null): string {
  return String(v || '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/\s+/g, '');
}

export function pushConfigured(): boolean {
  return Boolean(cleanKey(process.env.VAPID_PUBLIC_KEY) && cleanKey(process.env.VAPID_PRIVATE_KEY));
}

export function initWebPush() {
  if (!pushConfigured()) return false;
  if (configured) return true;
  const pub = cleanKey(process.env.VAPID_PUBLIC_KEY);
  const priv = cleanKey(process.env.VAPID_PRIVATE_KEY);
  const subject =
    (process.env.VAPID_SUBJECT || 'mailto:admin@filtraai.com').trim() ||
    'mailto:admin@filtraai.com';
  webpush.setVapidDetails(subject, pub, priv);
  configured = true;
  return true;
}

export function getVapidPublicKey(): string | null {
  const k = cleanKey(process.env.VAPID_PUBLIC_KEY);
  return k || null;
}

export async function ensurePushSchema(db: Database) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      empresa_id TEXT,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT,
      created_at TEXT NOT NULL,
      last_seen_at TEXT
    );
  `);
  try {
    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_push_empresa ON push_subscriptions(empresa_id)`
    );
  } catch {
    /* ok */
  }
}

export type PushSubInput = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userId?: string | null;
  empresaId?: string | null;
  userAgent?: string | null;
};

export async function saveSubscription(db: Database, input: PushSubInput) {
  if (!pushEndpointAllowed(input.endpoint)) {
    const err: any = new Error('endpoint de push não permitido.');
    err.status = 400;
    throw err;
  }
  const now = new Date().toISOString();
  const existing = await db.get(
    `SELECT id, empresa_id, user_id FROM push_subscriptions WHERE endpoint = ?`,
    [input.endpoint]
  );
  if (existing) {
    // Endpoint de outra empresa/usuário nunca é reassociado (IDOR):
    // quem conhece o endpoint não rouba a subscription do tenant.
    const donoEmpresa = existing.empresa_id ? String(existing.empresa_id) : null;
    const donoUser = existing.user_id ? String(existing.user_id) : null;
    if (
      (donoEmpresa && input.empresaId && donoEmpresa !== String(input.empresaId)) ||
      (donoUser && input.userId && donoUser !== String(input.userId) && donoEmpresa !== String(input.empresaId || ''))
    ) {
      const err: any = new Error('endpoint já vinculado a outra conta.');
      err.status = 409;
      throw err;
    }
    await db.run(
      `UPDATE push_subscriptions
       SET p256dh = ?, auth = ?, user_id = COALESCE(?, user_id),
           empresa_id = COALESCE(?, empresa_id), user_agent = ?, last_seen_at = ?
       WHERE endpoint = ?`,
      [
        input.keys.p256dh,
        input.keys.auth,
        input.userId || null,
        input.empresaId || null,
        input.userAgent || null,
        now,
        input.endpoint,
      ]
    );
    return existing.id as string;
  }
  const id = crypto.randomUUID();
  await db.run(
    `INSERT INTO push_subscriptions
     (id, user_id, empresa_id, endpoint, p256dh, auth, user_agent, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.userId || null,
      input.empresaId || null,
      input.endpoint,
      input.keys.p256dh,
      input.keys.auth,
      input.userAgent || null,
      now,
      now,
    ]
  );
  return id;
}

export async function removeSubscription(
  db: Database,
  endpoint: string,
  owner?: { userId?: string | null; empresaId?: string | null }
) {
  if (!owner?.userId && !owner?.empresaId) {
    await db.run(`DELETE FROM push_subscriptions WHERE endpoint = ?`, [endpoint]);
    return;
  }
  const clauses = ['endpoint = ?'];
  const params: any[] = [endpoint];
  const owners: string[] = [];
  if (owner.userId) { owners.push('user_id = ?'); params.push(owner.userId); }
  if (owner.empresaId) { owners.push('empresa_id = ?'); params.push(owner.empresaId); }
  clauses.push(`(${owners.join(' OR ')})`);
  await db.run(`DELETE FROM push_subscriptions WHERE ${clauses.join(' AND ')}`, params);
}

export type PushPayload = {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  empresaId?: string;
};

function absoluteUrl(pathOrUrl?: string): string {
  if (!pathOrUrl) return APP_URL;
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  return `${APP_URL}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
}

async function sendOne(
  db: Database,
  row: any,
  payload: PushPayload
): Promise<'ok' | 'gone' | 'error'> {
  if (!initWebPush()) return 'error';
  if (!pushEndpointAllowed(String(row.endpoint || ''))) return 'error';
  try {
    await webpush.sendNotification(
      {
        endpoint: row.endpoint,
        keys: { p256dh: row.p256dh, auth: row.auth },
      },
      JSON.stringify({
        title: payload.title,
        body: payload.body,
        url: absoluteUrl(payload.url),
        tag: payload.tag || 'filtra',
      }),
      { TTL: 60 * 60 }
    );
    return 'ok';
  } catch (e: any) {
    const status = e?.statusCode || e?.status;
    if (status === 404 || status === 410) {
      await removeSubscription(db, row.endpoint);
      return 'gone';
    }
    console.warn('push fail:', status || e?.message);
    return 'error';
  }
}

export async function sendPushToEmpresa(
  db: Database,
  empresaId: string,
  payload: PushPayload
): Promise<{ sent: number; gone: number; errors: number; subscriptions: number }> {
  if (!initWebPush()) return { sent: 0, gone: 0, errors: 0, subscriptions: 0 };
  await ensurePushSchema(db);
  const rows = await db.all(
    `SELECT * FROM push_subscriptions WHERE empresa_id = ?`,
    [empresaId]
  );
  const list = rows || [];
  if (list.length === 0) {
    console.warn(
      `[push] nenhuma subscription para empresa=${empresaId} — usuário precisa permitir notificações logado no painel`
    );
  }
  let sent = 0,
    gone = 0,
    errors = 0;
  for (const row of list) {
    const r = await sendOne(db, row, payload);
    if (r === 'ok') sent++;
    else if (r === 'gone') gone++;
    else errors++;
  }
  return { sent, gone, errors, subscriptions: list.length };
}

export async function notifyCrisisReview(
  db: Database,
  opts: { empresaId: string; rating: number; name?: string; slugOrId?: string }
) {
  if (opts.rating > 3) return;
  if (!pushConfigured()) {
    console.warn('[push] crise ignorada — VAPID não configurado');
    return;
  }
  const ref = opts.slugOrId || opts.empresaId;
  const result = await sendPushToEmpresa(db, opts.empresaId, {
    title: 'Filtra.IA — crítica privada',
    body: `Nova avaliação ${opts.rating}★${opts.name ? ` de ${opts.name}` : ''}. Abra o painel.`,
    url: `/painel/${ref}`,
    tag: `crise-${opts.empresaId}`,
    empresaId: opts.empresaId,
  });
  console.log(
    `[push] crise empresa=${opts.empresaId} sent=${result.sent} subs=${result.subscriptions}`
  );
}
