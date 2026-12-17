/**
 * WhatsApp oficial multi-tenant (Cloud API) para o Dot.
 * Spec: docs/spec-dot-whatsapp-oficial.md
 * Sem credenciais Meta configuradas, tudo falha fechado.
 */
import crypto from 'crypto';
import { getDb } from '../lib/db.js';

export type WaDb = {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: any[]): Promise<{ changes: number; lastID?: number }>;
  get<T = any>(sql: string, params?: any[]): Promise<T | undefined>;
  all<T = any>(sql: string, params?: any[]): Promise<T[]>;
};
const dbOf = (db?: WaDb) => db || (getDb() as unknown as WaDb);
const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();

export const WA_CATEGORIES = ['atraso', 'defeito', 'cobranca', 'cancelamento', 'duvida', 'outro'] as const;
export type WaCategory = (typeof WA_CATEGORIES)[number];
export const isWaCategory = (v: unknown): v is WaCategory =>
  typeof v === 'string' && (WA_CATEGORIES as readonly string[]).includes(v);

/* ------------------------------------------------------------ cripto */
function encKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const raw = (env.WHATSAPP_TOKEN_ENCRYPTION_KEY || '').trim();
  if (raw.length < 32) throw new Error('WHATSAPP_TOKEN_ENCRYPTION_KEY ausente ou curta (mín. 32 caracteres).');
  return crypto.createHash('sha256').update(raw).digest();
}
export function encryptToken(token: string, env?: NodeJS.ProcessEnv): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey(env), iv);
  const ct = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
}
export function decryptToken(enc: string, env?: NodeJS.ProcessEnv): string {
  const [v, iv, tag, ct] = String(enc || '').split('.');
  if (v !== 'v1' || !iv || !tag || !ct) throw new Error('Token criptografado inválido.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encKey(env), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
}

/* ------------------------------------------------------------ schema */
export async function ensureWhatsappSchema(db?: WaDb) {
  const d = dbOf(db);
  await d.exec(`CREATE TABLE IF NOT EXISTS whatsapp_connections (
    id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL UNIQUE, waba_id TEXT NOT NULL,
    phone_number_id TEXT NOT NULL UNIQUE, phone_number TEXT, display_name TEXT,
    status TEXT NOT NULL DEFAULT 'connected', token_encrypted TEXT NOT NULL,
    scopes TEXT, paused_all INTEGER NOT NULL DEFAULT 0,
    connected_at TEXT NOT NULL, updated_at TEXT NOT NULL, disconnected_at TEXT)`);
  await d.exec(`CREATE TABLE IF NOT EXISTS whatsapp_category_permissions (
    empresa_id TEXT NOT NULL, category TEXT NOT NULL, level INTEGER NOT NULL DEFAULT 1,
    max_discount_pct REAL, max_refund_cents INTEGER, paused INTEGER NOT NULL DEFAULT 0,
    updated_by TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (empresa_id, category))`);
  await d.exec(`CREATE TABLE IF NOT EXISTS whatsapp_pendencias (
    id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL, customer_phone TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'outro', status TEXT NOT NULL DEFAULT 'triada',
    last_inbound_at TEXT, opt_out INTEGER NOT NULL DEFAULT 0,
    human_requested INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (empresa_id, customer_phone))`);
  await d.exec(`CREATE TABLE IF NOT EXISTS whatsapp_messages (
    id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL, pendencia_id TEXT,
    wa_message_id TEXT NOT NULL UNIQUE, direction TEXT NOT NULL,
    body TEXT, status TEXT NOT NULL DEFAULT 'received', created_at TEXT NOT NULL)`);
  await d.exec(`CREATE TABLE IF NOT EXISTS whatsapp_audit (
    id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL, pendencia_id TEXT,
    event TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL)`);
  await d.exec(`CREATE TABLE IF NOT EXISTS whatsapp_usage_monthly (
    empresa_id TEXT NOT NULL, month TEXT NOT NULL, messages_sent INTEGER NOT NULL DEFAULT 0,
    proactive_sent INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL, PRIMARY KEY (empresa_id, month))`);
  // Migração de bases existentes (Postgres/SQLite).
  try { await d.exec('ALTER TABLE whatsapp_usage_monthly ADD COLUMN IF NOT EXISTS proactive_sent INTEGER NOT NULL DEFAULT 0'); }
  catch { try { await d.exec('ALTER TABLE whatsapp_usage_monthly ADD COLUMN proactive_sent INTEGER NOT NULL DEFAULT 0'); } catch { /* já existe */ } }
  await d.exec(`CREATE TABLE IF NOT EXISTS whatsapp_response_cache (
    empresa_id TEXT NOT NULL, category TEXT NOT NULL, text_hash TEXT NOT NULL,
    response TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (empresa_id, category, text_hash))`);
  await d.exec(`CREATE TABLE IF NOT EXISTS whatsapp_token_usage (
    id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL, pendencia_id TEXT,
    tokens INTEGER NOT NULL, created_at TEXT NOT NULL)`);
}

export async function audit(empresaId: string, event: string, details: Record<string, unknown> = {}, pendenciaId: string | null = null, db?: WaDb) {
  const safe = { ...details };
  delete (safe as any).token; delete (safe as any).access_token; delete (safe as any).pin;
  await dbOf(db).run('INSERT INTO whatsapp_audit (id, empresa_id, pendencia_id, event, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [uid(), empresaId, pendenciaId, event, JSON.stringify(safe), now()]);
}

/* ------------------------------------------------------------ conexão */
export function publicConnection(row: any) {
  if (!row) return null;
  return {
    id: row.id, empresa_id: row.empresa_id, waba_id: row.waba_id,
    phone_number_id: row.phone_number_id, phone_number: row.phone_number,
    display_name: row.display_name, status: row.status,
    paused_all: Number(row.paused_all) === 1,
    connected_at: row.connected_at, updated_at: row.updated_at,
  };
}
export async function getConnection(empresaId: string, db?: WaDb) {
  return dbOf(db).get('SELECT * FROM whatsapp_connections WHERE empresa_id = ?', [empresaId]);
}
export async function saveConnection(input: {
  empresaId: string; wabaId: string; phoneNumberId: string; phoneNumber?: string | null;
  displayName?: string | null; token: string; scopes?: string | null;
}, db?: WaDb, env?: NodeJS.ProcessEnv) {
  const d = dbOf(db);
  const other = await d.get('SELECT empresa_id FROM whatsapp_connections WHERE phone_number_id = ?', [input.phoneNumberId]);
  if (other && String(other.empresa_id) !== input.empresaId) throw new Error('Número já conectado a outra empresa.');
  const enc = encryptToken(input.token, env);
  const existing = await getConnection(input.empresaId, d);
  if (existing) {
    await d.run(`UPDATE whatsapp_connections SET waba_id=?, phone_number_id=?, phone_number=?, display_name=?,
      status='connected', token_encrypted=?, scopes=?, disconnected_at=NULL, updated_at=? WHERE empresa_id=?`,
      [input.wabaId, input.phoneNumberId, input.phoneNumber || null, input.displayName || null, enc, input.scopes || null, now(), input.empresaId]);
  } else {
    await d.run(`INSERT INTO whatsapp_connections (id, empresa_id, waba_id, phone_number_id, phone_number, display_name, status, token_encrypted, scopes, connected_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'connected', ?, ?, ?, ?)`,
      [uid(), input.empresaId, input.wabaId, input.phoneNumberId, input.phoneNumber || null, input.displayName || null, enc, input.scopes || null, now(), now()]);
  }
  await audit(input.empresaId, 'whatsapp.connected', { phone_number_id: input.phoneNumberId }, null, d);
  return publicConnection(await getConnection(input.empresaId, d));
}
export async function disconnect(empresaId: string, db?: WaDb) {
  const d = dbOf(db);
  await d.run(`UPDATE whatsapp_connections SET status='disconnected', token_encrypted='', disconnected_at=?, updated_at=? WHERE empresa_id=?`,
    [now(), now(), empresaId]);
  await audit(empresaId, 'whatsapp.disconnected', {}, null, d);
}
export async function setPausedAll(empresaId: string, paused: boolean, db?: WaDb) {
  const d = dbOf(db);
  await d.run('UPDATE whatsapp_connections SET paused_all=?, updated_at=? WHERE empresa_id=?', [paused ? 1 : 0, now(), empresaId]);
  await audit(empresaId, paused ? 'whatsapp.paused_all' : 'whatsapp.resumed_all', {}, null, d);
}

/* ------------------------------------------------------------ permissões */
export type WaPermission = { category: string; level: number; max_discount_pct: number | null; max_refund_cents: number | null; paused: boolean };
export async function listPermissions(empresaId: string, db?: WaDb): Promise<WaPermission[]> {
  const rows = await dbOf(db).all('SELECT * FROM whatsapp_category_permissions WHERE empresa_id = ?', [empresaId]);
  const byCat = new Map(rows.map((r: any) => [r.category, r]));
  return WA_CATEGORIES.map((category) => {
    const r: any = byCat.get(category);
    return {
      category, level: r ? Number(r.level) : 1,
      max_discount_pct: r?.max_discount_pct ?? null,
      max_refund_cents: r?.max_refund_cents ?? null,
      paused: r ? Number(r.paused) === 1 : false,
    };
  });
}
export async function getPermission(empresaId: string, category: string, db?: WaDb): Promise<WaPermission> {
  return (await listPermissions(empresaId, db)).find((p) => p.category === category)
    || { category, level: 1, max_discount_pct: null, max_refund_cents: null, paused: false };
}
export async function setPermission(empresaId: string, category: WaCategory, input: {
  level: number; maxDiscountPct?: number | null; maxRefundCents?: number | null; paused?: boolean;
}, updatedBy: string, db?: WaDb) {
  if (!Number.isInteger(input.level) || input.level < 0 || input.level > 4) throw new Error('Nível deve ser 0-4.');
  const d = dbOf(db);
  const existing = await d.get('SELECT category FROM whatsapp_category_permissions WHERE empresa_id=? AND category=?', [empresaId, category]);
  const params = [input.level, input.maxDiscountPct ?? null, input.maxRefundCents ?? null, input.paused ? 1 : 0, updatedBy, now()];
  if (existing) {
    await d.run('UPDATE whatsapp_category_permissions SET level=?, max_discount_pct=?, max_refund_cents=?, paused=?, updated_by=?, updated_at=? WHERE empresa_id=? AND category=?',
      [...params, empresaId, category]);
  } else {
    await d.run('INSERT INTO whatsapp_category_permissions (level, max_discount_pct, max_refund_cents, paused, updated_by, updated_at, empresa_id, category) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [...params, empresaId, category]);
  }
  await audit(empresaId, 'whatsapp.permission_updated', { category, level: input.level, paused: !!input.paused }, null, d);
  return getPermission(empresaId, category, d);
}

/* ------------------------------------------------------------ regras puras */
const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
export const isOptOut = (body: string) => /\b(parar|sair|cancelar mensagens|nao quero receber|stop|unsubscribe)\b/.test(norm(body || ''));
export const wantsHuman = (body: string) => /\b(humano|atendente|pessoa de verdade|falar com alguem)\b/.test(norm(body || ''));
export const promisesMoney = (body: string) =>
  /(reembolso|estorno|desconto|gratis|de graca|nao cobr|valor de volta)/.test(norm(body || '')) && /(vou|vamos|garanto|prometo|aprovado|liberado|faremos)/.test(norm(body || ''));

export function decideSend(input: {
  level: number; pausedAll?: boolean; pausedCategory?: boolean; optOut?: boolean;
  humanRequested?: boolean; lastInboundAt?: string | null; nowMs?: number;
  text?: string; templateName?: string | null; approvedDraft?: boolean;
}): { allow: boolean; mode: 'text' | 'template' | null; reason: string } {
  if (input.pausedAll) return { allow: false, mode: null, reason: 'kill_switch' };
  if (input.pausedCategory) return { allow: false, mode: null, reason: 'category_paused' };
  if (input.optOut) return { allow: false, mode: null, reason: 'opt_out' };
  if (input.humanRequested) return { allow: false, mode: null, reason: 'human_requested' };
  if (input.level < 2 && !input.approvedDraft) return { allow: false, mode: null, reason: 'level_below_2' };
  if (input.level === 2 && input.text && promisesMoney(input.text)) return { allow: false, mode: null, reason: 'money_promise_level_2' };
  const last = input.lastInboundAt ? Date.parse(input.lastInboundAt) : NaN;
  const within24h = Number.isFinite(last) && (input.nowMs ?? Date.now()) - last < 24 * 3600 * 1000;
  if (within24h && input.text) return { allow: true, mode: 'text', reason: 'within_24h' };
  if (input.templateName) return { allow: true, mode: 'template', reason: 'template_outside_24h' };
  return { allow: false, mode: null, reason: 'outside_24h_needs_template' };
}

export function verifyMetaSignature(rawBody: Buffer | string, header: string | undefined, secret: string | undefined): boolean {
  if (!secret || !header?.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected); const b = Buffer.from(header);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ------------------------------------------------------------ inbound */
export type InboundMessage = { phoneNumberId: string; waMessageId: string; from: string; body: string; timestamp?: string };
export function parseWebhook(payload: any): InboundMessage[] {
  const out: InboundMessage[] = [];
  for (const entry of payload?.entry || []) for (const change of entry?.changes || []) {
    const v = change?.value || {};
    const phoneNumberId = String(v?.metadata?.phone_number_id || '');
    for (const m of v?.messages || []) {
      out.push({
        phoneNumberId, waMessageId: String(m.id || ''), from: String(m.from || ''),
        body: String(m?.text?.body || m?.button?.text || m?.interactive?.button_reply?.title || ''),
        timestamp: m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : undefined,
      });
    }
  }
  return out.filter((m) => m.phoneNumberId && m.waMessageId && m.from);
}

export async function processInbound(msg: InboundMessage, db?: WaDb) {
  const d = dbOf(db);
  const conn = await d.get('SELECT * FROM whatsapp_connections WHERE phone_number_id = ?', [msg.phoneNumberId]);
  if (!conn || conn.status !== 'connected') return { ok: false, reason: 'unknown_phone_number_id' as const };
  const empresaId = String(conn.empresa_id);
  const dup = await d.get('SELECT id FROM whatsapp_messages WHERE wa_message_id = ?', [msg.waMessageId]);
  if (dup) return { ok: true, duplicate: true as const, empresaId };
  const ts = msg.timestamp || now();
  let pend = await d.get('SELECT * FROM whatsapp_pendencias WHERE empresa_id=? AND customer_phone=?', [empresaId, msg.from]);
  if (!pend) {
    const id = uid();
    await d.run(`INSERT INTO whatsapp_pendencias (id, empresa_id, customer_phone, category, status, last_inbound_at, created_at, updated_at)
      VALUES (?, ?, ?, 'outro', 'triada', ?, ?, ?)`, [id, empresaId, msg.from, ts, ts, ts]);
    pend = await d.get('SELECT * FROM whatsapp_pendencias WHERE id=?', [id]);
  }
  const optOut = isOptOut(msg.body); const human = wantsHuman(msg.body);
  await d.run(`UPDATE whatsapp_pendencias SET last_inbound_at=?, opt_out=?, human_requested=?,
    status=?, updated_at=? WHERE id=?`,
    [ts, optOut ? 1 : Number(pend.opt_out || 0), human ? 1 : Number(pend.human_requested || 0),
     human ? 'escalada' : pend.status, ts, pend.id]);
  await d.run(`INSERT INTO whatsapp_messages (id, empresa_id, pendencia_id, wa_message_id, direction, body, status, created_at)
    VALUES (?, ?, ?, ?, 'inbound', ?, 'received', ?)`, [uid(), empresaId, pend.id, msg.waMessageId, msg.body, ts]);
  await audit(empresaId, optOut ? 'whatsapp.opt_out' : human ? 'whatsapp.human_requested' : 'whatsapp.inbound',
    { category: pend.category }, pend.id, d);
  return { ok: true, duplicate: false as const, empresaId, pendenciaId: String(pend.id), optOut, human };
}


/** Avaliação 0-3 vira pendência na fila do Dot para resolver no WhatsApp. */
export async function abrirPendenciaAvaliacao(input:{empresaId:string;customerPhone:string;rating:number;comment?:string;reviewId?:number|string},db?:WaDb){
  const d=dbOf(db); await ensureWhatsappSchema(d); const ts=now();
  let pend=await d.get('SELECT * FROM whatsapp_pendencias WHERE empresa_id=? AND customer_phone=?',[input.empresaId,input.customerPhone]);
  // Avaliacao NAO e mensagem inbound: last_inbound_at fica NULL (nova) ou
  // intacto (existente). Fingir inbound abriria a janela de 24h sem o
  // cliente ter falado e cancelaria o outreach proativo indevidamente.
  // Opt-out/humano existentes tambem nao sao resetados.
  if(!pend){const id=uid();await d.run(`INSERT INTO whatsapp_pendencias (id, empresa_id, customer_phone, category, status, last_inbound_at, created_at, updated_at) VALUES (?, ?, ?, 'outro', 'triada', NULL, ?, ?)`,[id,input.empresaId,input.customerPhone,ts,ts]);pend=await d.get('SELECT * FROM whatsapp_pendencias WHERE id=?',[id]);}
  else await d.run(`UPDATE whatsapp_pendencias SET status=?, updated_at=? WHERE id=?`,[Number(pend.opt_out)===1||Number(pend.human_requested)===1?pend.status:'triada',ts,pend.id]);
  const body=`Avaliação ${input.rating} de 5 pelo link de avaliação.${input.comment?` Comentário: ${input.comment.slice(0,500)}`:''}`;
  await d.run(`INSERT INTO whatsapp_messages (id, empresa_id, pendencia_id, wa_message_id, direction, body, status, created_at) VALUES (?, ?, ?, ?, 'system', ?, 'recorded', ?)`,[uid(),input.empresaId,pend.id,`avaliacao:${input.reviewId??uid()}`,body,ts]);
  await audit(input.empresaId,'avaliacao.pendencia_aberta',{rating:input.rating,origem:'avaliacao'},String(pend.id),d);
  return {pendenciaId:String(pend.id)};
}

/* ------------------------------------------------------------ Graph API */
type FetchImpl = typeof fetch;
const graphBase = (env: NodeJS.ProcessEnv = process.env) =>
  `https://graph.facebook.com/${env.META_GRAPH_VERSION || 'v21.0'}`;

export async function exchangeCode(code: string, fetchImpl: FetchImpl = fetch, env: NodeJS.ProcessEnv = process.env) {
  const appId = env.META_APP_ID; const secret = env.META_APP_SECRET;
  if (!appId || !secret) throw new Error('META_APP_ID/META_APP_SECRET não configurados.');
  const url = `${graphBase(env)}/oauth/access_token?client_id=${encodeURIComponent(appId)}&client_secret=${encodeURIComponent(secret)}&code=${encodeURIComponent(code)}`;
  const res = await fetchImpl(url);
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error('Falha ao trocar code por token na Meta.');
  return String(data.access_token);
}

export async function sendWhatsapp(input: {
  empresaId: string; to: string; category: WaCategory; text?: string;
  templateName?: string; templateLanguage?: string; actionIntent?: string; plan?: string | null; approvedDraft?: boolean;
}, db?: WaDb, fetchImpl: FetchImpl = fetch, env: NodeJS.ProcessEnv = process.env) {
  const d = dbOf(db);
  const conn = await getConnection(input.empresaId, d);
  if (!conn || conn.status !== 'connected') return { ok: false, reason: 'not_connected' };
  const perm = await getPermission(input.empresaId, input.category, d);
  const pend = await d.get('SELECT * FROM whatsapp_pendencias WHERE empresa_id=? AND customer_phone=?', [input.empresaId, input.to]);
  if (input.actionIntent) {
    const blocked = Number(conn.paused_all) === 1 ? 'kill_switch'
      : perm.paused ? 'category_paused'
      : pend && Number(pend.opt_out) === 1 ? 'opt_out'
      : pend && Number(pend.human_requested) === 1 ? 'human_requested'
      : perm.level < 3 ? 'action_needs_level_3' : null;
    if (blocked) return { ok: false, reason: blocked, level: perm.level };
    await audit(input.empresaId, 'whatsapp.action_intent_registered',
      { category: input.category, action: input.actionIntent, max_discount_pct: perm.max_discount_pct, max_refund_cents: perm.max_refund_cents },
      pend?.id || null, d);
    return { ok: true, actionIntentRegistered: true, level: perm.level };
  }
  const decision = decideSend({
    level: perm.level, pausedAll: Number(conn.paused_all) === 1, pausedCategory: perm.paused,
    optOut: pend ? Number(pend.opt_out) === 1 : false,
    humanRequested: pend ? Number(pend.human_requested) === 1 : false,
    lastInboundAt: pend?.last_inbound_at || null,
    text: input.text, templateName: input.templateName, approvedDraft: input.approvedDraft,
  });
  if (!decision.allow) {
    await audit(input.empresaId, 'whatsapp.send_blocked', { category: input.category, reason: decision.reason, level: perm.level }, pend?.id || null, d);
    return { ok: false, reason: decision.reason, level: perm.level };
  }
  const usage = await getWhatsappUsage(input.empresaId, input.plan, d, env);
  // Proativa = template (fora da janela de 24h): pode cair em marketing
  // (R$0,3217) vs service na janela (R$0,035). Teto separado; estourou,
  // bloqueia SÓ a proativa — resposta na janela segue normal.
  const proactive = decision.mode === 'template';
  if (proactive && usage.proactive_sent >= usage.proactive_limit) {
    // Escala sem human_requested: resposta na janela precisa seguir livre.
    if (pend) await d.run(`UPDATE whatsapp_pendencias SET status='escalada', updated_at=? WHERE id=?`, [now(), pend.id]);
    await audit(input.empresaId, 'whatsapp.proactive_quota_exceeded', { category: input.category, plan: usage.plan, limit: usage.proactive_limit }, pend?.id || null, d);
    return { ok: false, reason: 'proactive_quota_exceeded', escalated: Boolean(pend), usage };
  }
  if (usage.messages_sent >= usage.messages_limit) {
    if (pend) await d.run(`UPDATE whatsapp_pendencias SET status='escalada', human_requested=1, updated_at=? WHERE id=?`, [now(), pend.id]);
    await audit(input.empresaId, 'whatsapp.quota_exceeded', { category: input.category, plan: usage.plan, limit: usage.messages_limit }, pend?.id || null, d);
    return { ok: false, reason: 'quota_exceeded', escalated: true, usage };
  }
  const token = decryptToken(String(conn.token_encrypted), env);
  const payload = decision.mode === 'template'
    ? { messaging_product: 'whatsapp', to: input.to, type: 'template', template: { name: input.templateName, language: { code: input.templateLanguage || 'pt_BR' } } }
    : { messaging_product: 'whatsapp', to: input.to, type: 'text', text: { body: input.text } };
  const res = await fetchImpl(`${graphBase(env)}/${conn.phone_number_id}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    await audit(input.empresaId, 'whatsapp.send_failed', { category: input.category, status: res.status }, pend?.id || null, d);
    return { ok: false, reason: 'graph_error', status: res.status };
  }
  const waId = String(data?.messages?.[0]?.id || uid());
  await d.run(`INSERT INTO whatsapp_messages (id, empresa_id, pendencia_id, wa_message_id, direction, body, status, created_at)
    VALUES (?, ?, ?, ?, 'outbound', ?, 'sent', ?)`,
    [uid(), input.empresaId, pend?.id || null, waId, input.text || `template:${input.templateName}`, now()]);
  await recordMessageSent(input.empresaId, proactive, d);
  // Limitador de tokens da pendência sem atrapalhar a resolução: o envio
  // nunca é bloqueado por tokens; >=80% sinaliza resumir, >=100% escala
  // para humano (auditoria + status), mantendo o cliente respondido.
  const tokenState = pend ? await tokenBudgetState(input.empresaId, pend.id, input.plan, d, env)
    .catch(() => null) : null;
  if (tokenState && tokenState.action !== 'ok') {
    if (tokenState.action === 'escalate' && pend) {
      await d.run(`UPDATE whatsapp_pendencias SET status='escalada', human_requested=1, updated_at=? WHERE id=?`,
        [now(), pend.id]).catch(() => undefined);
    }
    await audit(input.empresaId, 'whatsapp.token_budget_' + tokenState.action,
      { category: input.category, used: tokenState.used, budget: tokenState.budget }, pend?.id || null, d);
  }
  // Cache da resposta enviada, chaveada pela última mensagem do cliente:
  // repetição equivalente pode reusar sem gastar tokens de IA.
  if (pend && input.text) {
    const inbound = (await d.all(
      'SELECT * FROM whatsapp_messages WHERE empresa_id=? AND pendencia_id=? AND direction=?',
      [input.empresaId, pend.id, 'inbound']).catch(() => []))
      .sort((a: any, b: any) => String(b.created_at).localeCompare(String(a.created_at)))[0];
    if (inbound?.body) {
      await putCachedResponse(input.empresaId, input.category, String(inbound.body),
        input.text, input.plan, d, env).catch(() => undefined);
    }
  }
  await audit(input.empresaId, 'whatsapp.sent', { category: input.category, mode: decision.mode, level: perm.level }, pend?.id || null, d);
  return { ok: true, waMessageId: waId, mode: decision.mode, level: perm.level,
    token_budget: tokenState };
}

/* ------------------------------------------- cotas, cache, tokens, leitura */
/** Defaults por plano; ajuste sem código via WA_QUOTA_<PLANO>_MESSAGES,
 * WA_TOKEN_BUDGET_<PLANO> e WA_CACHE_TTL_<PLANO>_HOURS. Plano desconhecido
 * usa defaults de trial. Nível do Dot NÃO depende do plano. */
// Calibrado 14/12/2026: planos inicial R$69,90, pro R$109,90, ultra
// R$199,90, corporativo R$499,90, rei R$999,90. Meta Brasil (out/2026):
// service/utility R$0,035/msg entregue, 1.000 service/mês grátis por
// número; marketing R$0,3217. Quem paga a Meta ainda é decisão do Lucas;
// cota é ajustável por env sem deploy de código. Teto proativo separado
// (WA_QUOTA_<PLANO>_PROACTIVE): custo marketing máx./mês trial R$3,22,
// inicial R$8,04, pro R$16,09, ultra R$32,17, corporativo R$64,34,
// enterprise/rei R$144,77.
const PLAN_DEFAULTS: Record<string, { messages: number; proactive: number; tokenBudget: number; cacheTtlHours: number }> = {
  trial: { messages: 200, proactive: 10, tokenBudget: 2000, cacheTtlHours: 168 },
  inicial: { messages: 500, proactive: 25, tokenBudget: 3000, cacheTtlHours: 120 },
  pro: { messages: 950, proactive: 50, tokenBudget: 4000, cacheTtlHours: 72 },
  ultra: { messages: 2250, proactive: 100, tokenBudget: 6000, cacheTtlHours: 48 },
  corporativo: { messages: 5000, proactive: 200, tokenBudget: 10000, cacheTtlHours: 24 },
  rei: { messages: 11000, proactive: 450, tokenBudget: 16000, cacheTtlHours: 12 },
};
export function whatsappPlanLimits(plan?: string | null, env: NodeJS.ProcessEnv = process.env) {
  const key = String(plan || '').toLowerCase().replace(/-anual$/, '');
  const canonical = key === 'corp' || key === 'corporate' ? 'corporativo' : key === 'enterprise' ? 'rei' : key;
  const base = PLAN_DEFAULTS[canonical] || PLAN_DEFAULTS.trial;
  const up = (canonical || 'trial').toUpperCase();
  const num = (name: string, fallback: number) => {
    const v = Number(env[name]); return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
  };
  return {
    plan: PLAN_DEFAULTS[canonical] ? canonical : 'trial',
    messages_limit: num(`WA_QUOTA_${up}_MESSAGES`, base.messages),
    proactive_limit: num(`WA_QUOTA_${up}_PROACTIVE`,
      key === 'enterprise' ? num('WA_QUOTA_ENTERPRISE_PROACTIVE', base.proactive) : base.proactive),
    token_budget_per_pendencia: num(`WA_TOKEN_BUDGET_${up}`, base.tokenBudget),
    cache_ttl_hours: num(`WA_CACHE_TTL_${up}_HOURS`, base.cacheTtlHours),
  };
}
const monthKey = (d = new Date()) => d.toISOString().slice(0, 7);
export async function getWhatsappUsage(empresaId: string, plan?: string | null, db?: WaDb, env: NodeJS.ProcessEnv = process.env) {
  const limits = whatsappPlanLimits(plan, env);
  const row = await dbOf(db).get('SELECT * FROM whatsapp_usage_monthly WHERE empresa_id=? AND month=?', [empresaId, monthKey()]);
  const sent = Number(row?.messages_sent || 0);
  const proactiveSent = Number(row?.proactive_sent || 0);
  return { ...limits, month: monthKey(), messages_sent: sent,
    messages_remaining: Math.max(0, limits.messages_limit - sent),
    proactive_sent: proactiveSent,
    proactive_remaining: Math.max(0, limits.proactive_limit - proactiveSent) };
}
async function recordMessageSent(empresaId: string, proactive: boolean, db?: WaDb) {
  const d = dbOf(db); const month = monthKey();
  const row = await d.get('SELECT * FROM whatsapp_usage_monthly WHERE empresa_id=? AND month=?', [empresaId, month]);
  if (row) await d.run('UPDATE whatsapp_usage_monthly SET messages_sent=?, proactive_sent=?, updated_at=? WHERE empresa_id=? AND month=?',
    [Number(row.messages_sent || 0) + 1, Number(row.proactive_sent || 0) + (proactive ? 1 : 0), now(), empresaId, month]);
  else await d.run('INSERT INTO whatsapp_usage_monthly (empresa_id, month, messages_sent, proactive_sent, updated_at) VALUES (?, ?, ?, ?, ?)',
    [empresaId, month, 1, proactive ? 1 : 0, now()]);
}
const cacheHash = (text: string) => crypto.createHash('sha256')
  .update(norm(text).replace(/\s+/g, ' ').trim()).digest('hex');
export async function getCachedResponse(empresaId: string, category: string, text: string, db?: WaDb) {
  const row = await dbOf(db).get(
    'SELECT * FROM whatsapp_response_cache WHERE empresa_id=? AND category=? AND text_hash=?',
    [empresaId, category, cacheHash(text)]);
  if (!row || String(row.expires_at) <= now()) return null;
  return String(row.response);
}
export async function putCachedResponse(empresaId: string, category: string, text: string, response: string,
  plan?: string | null, db?: WaDb, env: NodeJS.ProcessEnv = process.env) {
  const d = dbOf(db); const hash = cacheHash(text);
  const expires = new Date(Date.now() + whatsappPlanLimits(plan, env).cache_ttl_hours * 3600_000).toISOString();
  const row = await d.get('SELECT * FROM whatsapp_response_cache WHERE empresa_id=? AND category=? AND text_hash=?', [empresaId, category, hash]);
  if (row) await d.run('UPDATE whatsapp_response_cache SET response=?, expires_at=? WHERE empresa_id=? AND category=? AND text_hash=?',
    [response, expires, empresaId, category, hash]);
  else await d.run('INSERT INTO whatsapp_response_cache (empresa_id, category, text_hash, response, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [empresaId, category, hash, response, expires, now()]);
}
export async function recordTokenUsage(empresaId: string, pendenciaId: string | null, tokens: number, db?: WaDb) {
  await dbOf(db).run('INSERT INTO whatsapp_token_usage (id, empresa_id, pendencia_id, tokens, created_at) VALUES (?, ?, ?, ?, ?)',
    [uid(), empresaId, pendenciaId, Math.max(0, Math.floor(tokens)), now()]);
}
/** Degradação graciosa: >=80% resumir contexto/modelo barato; >=100% escalar
 * para humano em vez de travar ou deixar o cliente sem resposta. */
export async function tokenBudgetState(empresaId: string, pendenciaId: string, plan?: string | null, db?: WaDb, env: NodeJS.ProcessEnv = process.env) {
  const rows = await dbOf(db).all('SELECT * FROM whatsapp_token_usage WHERE empresa_id=? AND pendencia_id=?', [empresaId, pendenciaId]);
  const used = rows.reduce((sum: number, r: any) => sum + Number(r.tokens || 0), 0);
  const budget = whatsappPlanLimits(plan, env).token_budget_per_pendencia;
  return { used, budget, remaining: Math.max(0, budget - used),
    action: used >= budget ? 'escalate' as const : used >= budget * 0.8 ? 'summarize' as const : 'ok' as const };
}
const publicPendencia = (r: any) => ({
  id: r.id, customer_phone: r.customer_phone, category: r.category, status: r.status,
  last_inbound_at: r.last_inbound_at, opt_out: Number(r.opt_out) === 1,
  human_requested: Number(r.human_requested) === 1, summary: r.summary ?? null,
  confidence: r.confidence ?? null, created_at: r.created_at, updated_at: r.updated_at,
});
export async function listPendencias(empresaId: string,
  opts: { status?: string; category?: string; limit?: number; offset?: number } = {}, db?: WaDb) {
  let rows = await dbOf(db).all('SELECT * FROM whatsapp_pendencias WHERE empresa_id=?', [empresaId]);
  if (opts.status) rows = rows.filter((r: any) => r.status === opts.status);
  if (opts.category) rows = rows.filter((r: any) => r.category === opts.category);
  rows.sort((a: any, b: any) => String(b.updated_at).localeCompare(String(a.updated_at)));
  const limit = Math.min(100, Math.max(1, Math.floor(opts.limit || 50)));
  const offset = Math.max(0, Math.floor(opts.offset || 0));
  return { total: rows.length, limit, offset, pendencias: rows.slice(offset, offset + limit).map(publicPendencia) };
}
export async function getPendenciaDetail(empresaId: string, pendenciaId: string, db?: WaDb) {
  const d = dbOf(db);
  const pend = await d.get('SELECT * FROM whatsapp_pendencias WHERE empresa_id=? AND id=?', [empresaId, pendenciaId]);
  if (!pend) return null;
  const messages = (await d.all('SELECT * FROM whatsapp_messages WHERE empresa_id=? AND pendencia_id=?', [empresaId, pendenciaId]))
    .sort((a: any, b: any) => String(a.created_at).localeCompare(String(b.created_at)))
    .map((m: any) => ({ id: m.id, wa_message_id: m.wa_message_id, direction: m.direction, body: m.body, status: m.status, created_at: m.created_at }));
  const auditRows = (await d.all('SELECT * FROM whatsapp_audit WHERE empresa_id=? AND pendencia_id=?', [empresaId, pendenciaId]))
    .sort((a: any, b: any) => String(a.created_at).localeCompare(String(b.created_at)))
    .map((a: any) => ({ event: a.event, details: JSON.parse(a.details_json || '{}'), created_at: a.created_at }));
  return { pendencia: publicPendencia(pend), messages, audit: auditRows };
}
export async function getWhatsappMetrics(empresaId: string, plan?: string | null, db?: WaDb, env: NodeJS.ProcessEnv = process.env) {
  const rows = await dbOf(db).all('SELECT * FROM whatsapp_pendencias WHERE empresa_id=?', [empresaId]);
  const resolved = rows.filter((r: any) => r.status === 'resolvida');
  const durations = resolved.map((r: any) => Date.parse(r.updated_at) - Date.parse(r.created_at)).filter((v: number) => v >= 0);
  return {
    total: rows.length,
    abertas: rows.filter((r: any) => !['resolvida', 'encerrada'].includes(r.status)).length,
    resolvidas: resolved.length,
    escaladas: rows.filter((r: any) => r.status === 'escalada' || Number(r.human_requested) === 1).length,
    tempo_medio_resolucao_ms: durations.length ? Math.round(durations.reduce((a: number, b: number) => a + b, 0) / durations.length) : null,
    usage: await getWhatsappUsage(empresaId, plan, db, env),
  };
}

export function whatsappConfig(env: NodeJS.ProcessEnv = process.env) {
  return {
    meta_app_id: env.META_APP_ID || null,
    meta_wa_config_id: env.META_WA_CONFIG_ID || null,
    configured: Boolean(env.META_APP_ID && env.META_APP_SECRET && env.META_WA_CONFIG_ID && env.META_WA_VERIFY_TOKEN && (env.WHATSAPP_TOKEN_ENCRYPTION_KEY || '').length >= 32),
  };
}
