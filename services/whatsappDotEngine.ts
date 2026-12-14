/**
 * Motor do Dot no WhatsApp oficial: executa os níveis 0-4 ao receber
 * mensagem. Travas (desligamento de emergência, parar, pedido de humano,
 * cotas) vivem em whatsappOfficial.ts e sempre vencem o motor.
 */
import crypto from 'crypto';
import { callAI } from '../groqService.js';
import {
  audit, ensureWhatsappSchema, getCachedResponse, getConnection, getPermission,
  isWaCategory, processInbound, promisesMoney, putCachedResponse, recordTokenUsage,
  sendWhatsapp, tokenBudgetState, type InboundMessage, type WaCategory, type WaDb,
} from './whatsappOfficial.js';
import { writeReviewUrl, parsePlaceId } from './googleReviews.js';

const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const norm = (s: string) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

export type DotAi = (system: string, user: string) => Promise<{ text: string; tokens: number }>;
export type EngineDeps = {
  db?: WaDb; fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv;
  ai?: DotAi | null; plan?: string | null;
};
const defaultAi = (empresaId: string): DotAi => async (system, user) => {
  const r = await callAI(system, user, 220, 0.3,
    { empresaId, tipo: 'whatsapp_dot', feature: 'whatsapp_dot', skipUsageRecord: true });
  return { text: r.text, tokens: r.tokens };
};

export async function ensureDotEngineSchema(db?: WaDb) {
  await ensureWhatsappSchema(db);
  const d = db as WaDb;
  const exec = async (sql: string) => { try { await d.exec(sql); } catch { /* já existe */ } };
  if (d) {
    await exec('ALTER TABLE whatsapp_pendencias ADD COLUMN summary TEXT');
    await exec('ALTER TABLE whatsapp_pendencias ADD COLUMN confidence REAL');
    await d.exec(`CREATE TABLE IF NOT EXISTS whatsapp_drafts (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL, pendencia_id TEXT NOT NULL,
      customer_phone TEXT NOT NULL, category TEXT NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pendente_aprovacao', decided_by TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    await d.exec(`CREATE TABLE IF NOT EXISTS whatsapp_actions (
      id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL, pendencia_id TEXT NOT NULL,
      type TEXT NOT NULL, status TEXT NOT NULL, value_cents INTEGER, value_pct REAL,
      details_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  }
}

/* ---------------------------------------------------------- classificação */
const RULES: Array<[WaCategory, RegExp]> = [
  ['cancelamento', /\b(cancelar|cancelamento|desistir|encerrar assinatura)\b/],
  ['cobranca', /\b(cobranca|cobrado|boleto|fatura|pagamento|reembolso|estorno|desconto|preco|valor)\b/],
  ['defeito', /\b(defeito|quebrou|quebrado|nao funciona|parou de funcionar|falha|erro|travou)\b/],
  ['atraso', /\b(atraso|atrasou|atrasado|nao chegou|demora|prazo de entrega|entrega)\b/],
  ['duvida', /\b(como|quando|onde|qual|horario|funciona|duvida|informacao)\b|\?/],
];
export function classifyDeterministic(body: string): { category: WaCategory; confidence: number } {
  const b = norm(body);
  for (const [category, re] of RULES) if (re.test(b)) return { category, confidence: 0.85 };
  return { category: 'outro', confidence: 0.35 };
}
export const summarize = (body: string, category: WaCategory) =>
  `${category}: ${(body || '').trim().slice(0, 140)}`;

/* ---------------------------------------------------------- ações nível 3+ */
export type DetectedAction =
  | { type: 'desconto'; pct: number }
  | { type: 'reembolso'; cents: number }
  | { type: 'reagendar' | 'trocar' | 'abrir_chamado' };
export function detectAction(body: string): DetectedAction | null {
  const b = norm(body);
  const pct = b.match(/desconto[^0-9]{0,20}(\d+(?:[.,]\d+)?)\s*%/);
  if (pct) return { type: 'desconto', pct: Number(pct[1].replace(',', '.')) };
  const money = b.match(/(?:reembolso|estorno)[^0-9]{0,20}(?:r\$\s*)?(\d+(?:[.,]\d{1,2})?)/);
  if (money) return { type: 'reembolso', cents: Math.round(Number(money[1].replace(',', '.')) * 100) };
  if (/\b(reagendar|remarcar|mudar o horario|trocar o horario)\b/.test(b)) return { type: 'reagendar' };
  if (/\b(trocar|troca|substituir)\b/.test(b)) return { type: 'trocar' };
  if (/\b(chamado|suporte tecnico|visita tecnica)\b/.test(b)) return { type: 'abrir_chamado' };
  return null;
}

const FALLBACK_REPLY: Record<WaCategory, string> = {
  atraso: 'Obrigado por avisar. Já registrei o atraso e vou acompanhar a entrega para você.',
  defeito: 'Sinto muito pelo problema. Registrei o defeito e já estamos verificando a melhor solução.',
  cobranca: 'Recebi sua mensagem sobre a cobrança e já registrei para conferência.',
  cancelamento: 'Recebi seu pedido de cancelamento e já registrei para tratamento.',
  duvida: 'Obrigado pela mensagem. Já registrei sua dúvida e retorno com a informação.',
  outro: 'Obrigado pela mensagem. Já registrei e estamos cuidando disso.',
};

async function generateReply(deps: EngineDeps, empresaId: string, pendenciaId: string,
  category: WaCategory, body: string): Promise<{ text: string; source: 'cache' | 'ia' | 'fallback' }> {
  const cached = await getCachedResponse(empresaId, category, body, deps.db).catch(() => null);
  if (cached) return { text: cached, source: 'cache' };
  const budget = await tokenBudgetState(empresaId, pendenciaId, deps.plan, deps.db, deps.env).catch(() => null);
  const ai = deps.ai === undefined ? defaultAi(empresaId) : deps.ai;
  if (ai && budget?.action !== 'escalate') {
    try {
      const r = await ai(
        'Você é o Dot, atendente da empresa no WhatsApp. Responda em português simples, curto e formal. Nunca prometa dinheiro, desconto, reembolso, prazo ou exceção.',
        `Categoria: ${category}. Mensagem do cliente: ${body.slice(0, 600)}`);
      await recordTokenUsage(empresaId, pendenciaId, r.tokens, deps.db).catch(() => undefined);
      const text = r.text.trim().slice(0, 900);
      if (text && !promisesMoney(text)) {
        await putCachedResponse(empresaId, category, body, text, deps.plan, deps.db, deps.env).catch(() => undefined);
        return { text, source: 'ia' };
      }
    } catch { /* degrada para fallback */ }
  }
  return { text: FALLBACK_REPLY[category], source: 'fallback' };
}

async function classifyWithAi(deps: EngineDeps, empresaId: string, pendenciaId: string, body: string) {
  const det = classifyDeterministic(body);
  if (det.confidence >= 0.6) return det;
  const ai = deps.ai === undefined ? defaultAi(empresaId) : deps.ai;
  if (!ai) return det;
  try {
    const r = await ai(
      'Classifique a mensagem em uma categoria: atraso, defeito, cobranca, cancelamento, duvida, outro. Responda só JSON {"category":"...","confidence":0.0}.',
      body.slice(0, 600));
    await recordTokenUsage(empresaId, pendenciaId, r.tokens, deps.db).catch(() => undefined);
    const parsed = JSON.parse(r.text.match(/\{[^}]*\}/)?.[0] || '{}');
    if (isWaCategory(parsed.category)) {
      return { category: parsed.category, confidence: Math.min(1, Math.max(0, Number(parsed.confidence) || 0.6)) };
    }
  } catch { /* mantém determinístico */ }
  return det;
}

async function recordAction(deps: EngineDeps, empresaId: string, pendenciaId: string,
  action: DetectedAction, status: 'executada' | 'escalada', details: Record<string, unknown>) {
  const id = uid();
  await deps.db!.run(`INSERT INTO whatsapp_actions (id, empresa_id, pendencia_id, type, status, value_cents, value_pct, details_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, empresaId, pendenciaId, action.type, status,
     action.type === 'reembolso' ? action.cents : null,
     action.type === 'desconto' ? action.pct : null,
     JSON.stringify(details), now(), now()]);
  return id;
}

const ACTION_TEXT: Record<DetectedAction['type'], string> = {
  desconto: 'Desconto registrado e aplicado dentro do limite autorizado pela empresa.',
  reembolso: 'Reembolso registrado dentro do limite autorizado pela empresa.',
  reagendar: 'Reagendamento registrado. Nossa equipe confirma o novo horário por aqui.',
  trocar: 'Troca registrada. Nossa equipe combina a coleta e a entrega por aqui.',
  abrir_chamado: 'Chamado aberto e registrado. Nossa equipe acompanha por aqui.',
};

/* ---------------------------------------------------------- motor */
export async function processInboundWithDot(msg: InboundMessage, deps: EngineDeps = {}) {
  const d = deps.db;
  if (d) await ensureDotEngineSchema(d);
  const inbound = await processInbound(msg, d);
  if (!inbound.ok || inbound.duplicate || !inbound.pendenciaId) return { ...inbound, engine: 'sem_acao' as const };
  const empresaId = inbound.empresaId; const pendenciaId = inbound.pendenciaId;
  if (inbound.optOut || inbound.human) return { ...inbound, engine: 'parado_pelo_cliente' as const };

  const { category, confidence } = await classifyWithAi(deps, empresaId, pendenciaId, msg.body);
  const summary = summarize(msg.body, category);
  if (d) await d.run('UPDATE whatsapp_pendencias SET category=?, summary=?, confidence=?, updated_at=? WHERE id=?',
    [category, summary, confidence, now(), pendenciaId]).catch(() => undefined);
  const perm = await getPermission(empresaId, category, d);
  const conn = await getConnection(empresaId, d);
  await audit(empresaId, 'whatsapp.dot_classified',
    { category, confidence, level: perm.level, summary }, pendenciaId, d);
  if (Number(conn?.paused_all) === 1 || perm.paused) {
    await audit(empresaId, 'whatsapp.dot_paused', { category, level: perm.level }, pendenciaId, d);
    return { ...inbound, engine: 'pausado' as const, category, confidence, level: perm.level };
  }
  const send = (text: string, approvedDraft = false) => sendWhatsapp(
    { empresaId, to: msg.from, category, text, plan: deps.plan, approvedDraft },
    d, deps.fetchImpl, deps.env);
  const escalate = async (reason: string) => {
    if (d) await d.run(`UPDATE whatsapp_pendencias SET status='escalada', updated_at=? WHERE id=?`, [now(), pendenciaId]);
    await audit(empresaId, 'whatsapp.dot_escalated', { category, level: perm.level, reason }, pendenciaId, d);
    return { ...inbound, engine: 'escalado' as const, category, confidence, level: perm.level, reason };
  };

  if (perm.level === 0) return { ...inbound, engine: 'observado' as const, category, confidence, level: 0, summary };

  if (perm.level === 1) {
    const reply = await generateReply(deps, empresaId, pendenciaId, category, msg.body);
    const draftId = uid();
    if (d) await d.run(`INSERT INTO whatsapp_drafts (id, empresa_id, pendencia_id, customer_phone, category, body, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pendente_aprovacao', ?, ?)`,
      [draftId, empresaId, pendenciaId, msg.from, category, reply.text, now(), now()]);
    await audit(empresaId, 'whatsapp.draft_created', { category, draft_id: draftId, source: reply.source }, pendenciaId, d);
    return { ...inbound, engine: 'rascunho_criado' as const, category, confidence, level: 1, draftId };
  }

  if (confidence < 0.6) return escalate('baixa_confianca');

  if (perm.level >= 3) {
    const action = detectAction(msg.body);
    if (action) {
      const overCap = action.type === 'desconto'
        ? perm.max_discount_pct == null || action.pct > Number(perm.max_discount_pct)
        : action.type === 'reembolso'
          ? perm.max_refund_cents == null || action.cents > Number(perm.max_refund_cents)
          : false;
      if (overCap) {
        if (d) await recordAction(deps, empresaId, pendenciaId, action, 'escalada', { motivo: 'acima_do_teto' });
        return escalate('acima_do_teto');
      }
      const actionId = d ? await recordAction(deps, empresaId, pendenciaId, action, 'executada',
        { nivel: perm.level, sem_movimentacao_real: action.type === 'desconto' || action.type === 'reembolso' }) : null;
      await audit(empresaId, 'whatsapp.action_executed',
        { category, type: action.type, action_id: actionId, level: perm.level }, pendenciaId, d);
      const sent = await send(ACTION_TEXT[action.type]);
      if (perm.level === 4 && sent.ok) return closeWithGoogleInvite(deps, empresaId, pendenciaId, msg.from, category);
      return { ...inbound, engine: 'acao_executada' as const, category, confidence, level: perm.level, action: action.type, actionId, sent: sent.ok };
    }
  }

  const reply = await generateReply(deps, empresaId, pendenciaId, category, msg.body);
  if (perm.level === 2 && promisesMoney(reply.text)) return escalate('promessa_de_dinheiro');
  const sent = await send(reply.text);
  if (!sent.ok) return { ...inbound, engine: 'envio_bloqueado' as const, category, confidence, level: perm.level, reason: sent.reason };
  if (perm.level === 4) return closeWithGoogleInvite(deps, empresaId, pendenciaId, msg.from, category);
  return { ...inbound, engine: 'respondido' as const, category, confidence, level: perm.level, source: reply.source };
}

async function closeWithGoogleInvite(deps: EngineDeps, empresaId: string, pendenciaId: string,
  to: string, category: WaCategory) {
  const d = deps.db;
  if (d) await d.run(`UPDATE whatsapp_pendencias SET status='resolvida', updated_at=? WHERE id=?`, [now(), pendenciaId]);
  await audit(empresaId, 'whatsapp.dot_resolved', { category, level: 4 }, pendenciaId, d);
  // Convite neutro igual para todos, via modelo aprovado: conta na cota
  // proativa. Sem modelo configurado, registra e não inventa envio.
  const template = deps.env?.META_WA_REVIEW_TEMPLATE || process.env.META_WA_REVIEW_TEMPLATE;
  let invite: any = { ok: false, reason: 'sem_modelo_convite' };
  if (template) {
    invite = await sendWhatsapp(
      { empresaId, to, category, templateName: template, plan: deps.plan },
      d, deps.fetchImpl, deps.env);
  }
  await audit(empresaId, 'whatsapp.google_invite', { category, ok: invite.ok, reason: invite.reason || null }, pendenciaId, d);
  return { ok: true, duplicate: false as const, empresaId, pendenciaId,
    engine: 'resolvido_e_convidado' as const, category, level: 4, inviteOk: invite.ok };
}

/* ---------------------------------------------------------- rascunhos */
export async function listDrafts(empresaId: string, db?: WaDb) {
  if (!db) return [];
  const rows = await db.all('SELECT * FROM whatsapp_drafts WHERE empresa_id=?', [empresaId]).catch(() => []);
  return rows.sort((a: any, b: any) => String(b.created_at).localeCompare(String(a.created_at)));
}
export async function decideDraft(empresaId: string, draftId: string, approve: boolean,
  decidedBy: string, deps: EngineDeps = {}) {
  const d = deps.db;
  if (!d) return { ok: false, reason: 'sem_banco' };
  await ensureDotEngineSchema(d);
  const draft = await d.get('SELECT * FROM whatsapp_drafts WHERE empresa_id=? AND id=?', [empresaId, draftId]);
  if (!draft) return { ok: false, reason: 'rascunho_nao_encontrado' };
  if (draft.status !== 'pendente_aprovacao') return { ok: false, reason: 'rascunho_ja_decidido' };
  if (!approve) {
    await d.run(`UPDATE whatsapp_drafts SET status='rejeitado', decided_by=?, updated_at=? WHERE id=?`,
      [decidedBy, now(), draftId]);
    await audit(empresaId, 'whatsapp.draft_rejected', { draft_id: draftId }, draft.pendencia_id, d);
    return { ok: true, status: 'rejeitado' };
  }
  const sent = await sendWhatsapp(
    { empresaId, to: draft.customer_phone, category: draft.category, text: draft.body,
      plan: deps.plan, approvedDraft: true },
    d, deps.fetchImpl, deps.env);
  if (!sent.ok) return { ok: false, reason: sent.reason, status: 'pendente_aprovacao' };
  await d.run(`UPDATE whatsapp_drafts SET status='aprovado_e_enviado', decided_by=?, updated_at=? WHERE id=?`,
    [decidedBy, now(), draftId]);
  await audit(empresaId, 'whatsapp.draft_approved_sent', { draft_id: draftId }, draft.pendencia_id, d);
  return { ok: true, status: 'aprovado_e_enviado' };
}

export async function listActions(empresaId: string, db?: WaDb) {
  if (!db) return [];
  const rows = await db.all('SELECT * FROM whatsapp_actions WHERE empresa_id=?', [empresaId]).catch(() => []);
  return rows.sort((a: any, b: any) => String(b.created_at).localeCompare(String(a.created_at)));
}

/** Endereço direto de avaliação da empresa, quando houver place_id/link. */
export async function googleInviteUrl(empresaId: string, db?: WaDb) {
  if (!db) return null;
  const empresa = await db.get('SELECT * FROM empresas WHERE id=?', [empresaId]).catch(() => null);
  if (!empresa) return null;
  return writeReviewUrl(empresa.google_place_id || parsePlaceId(empresa.google_review_url), empresa.google_review_url);
}
