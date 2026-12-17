/**
 * Contato proativo do Filtra Dot (portado do monorepo saas-reputacao-ia,
 * mesmo projeto, e adaptado ao backend de produção LU9DI/backend):
 * cliente nota <=3 que deixou client_whatsapp, consentiu explicitamente
 * e NAO entrou em contato em 24h recebe contato do Dot, em linguagem
 * natural. Se contatar antes, nenhum outreach.
 *
 * Gates (falha fechado, nesta ordem):
 * - FILTRA_DOT_PROACTIVE_ENABLED=1 liga; padrao DESLIGADO. Com o gate
 *   desligado nada e agendado, nada e processado e nenhum DDL roda.
 * - Consentimento explicito do formulario (reviews.proactive_consent=1,
 *   checkbox opcional): sem ele nada e agendado, e o disparo reconfere
 *   o consentimento gravado antes de enviar.
 * - Fora da janela de atendimento de 24h do cliente, so template
 *   utility aprovado (WHATSAPP_PROACTIVE_TEMPLATE, nome via env; o
 *   template aprovado precisa ser sem parametros, pois sendWhatsapp
 *   nao envia parameters). Sem template configurado: estado escalated
 *   + auditoria, nunca texto livre. O envio ainda passa por
 *   sendWhatsapp/decideSend (kill switch, pausa, opt-out, humano,
 *   nivel da categoria >= 2, cotas) — qualquer bloqueio escala.
 * - Opt-out e pedido de humano honrados via whatsapp_pendencias.
 * Sinal de contato: whatsapp_pendencias.last_inbound_at posterior a
 * review (webhook oficial; abrirPendenciaAvaliacao NAO grava
 * last_inbound_at — avaliacao nao e mensagem inbound). Contato pelo
 * numero pessoal/wa.me fora da API oficial nao e detectavel — limite
 * declarado; reviews.treated_at tambem cancela como resolvido.
 * O processamento roda na rodada existente do dotScheduler (que ja tem
 * lock dot:scheduler entre instancias); cada linha e reivindicada com
 * UPDATE ... WHERE status='pending' antes de qualquer envio, entao
 * rodadas concorrentes nao disparam duas vezes.
 */
import crypto from 'crypto';
import { getDb } from '../lib/db.js';
import { ensureWhatsappSchema, sendWhatsapp, audit, type WaDb } from './whatsappOfficial.js';

const dbOf = (db?: WaDb) => db || (getDb() as unknown as WaDb);
const uid = () => crypto.randomUUID();
export const OUTREACH_DELAY_MS = 24 * 3600 * 1000;

export const proactiveEnabled = (env: NodeJS.ProcessEnv = process.env) =>
  env.FILTRA_DOT_PROACTIVE_ENABLED === '1';

/** Ajusta para janela comercial 8h-20h America/Sao_Paulo (configuravel). */
export function businessHoursAdjust(dueMs: number, env: NodeJS.ProcessEnv = process.env): number {
  const startH = Number(env.FILTRA_DOT_PROACTIVE_START_HOUR ?? 8);
  const endH = Number(env.FILTRA_DOT_PROACTIVE_END_HOUR ?? 20);
  const tz = env.FILTRA_DOT_PROACTIVE_TZ || 'America/Sao_Paulo';
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false })
    .formatToParts(new Date(dueMs));
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 12) % 24;
  if (hour >= startH && hour < endH) return dueMs;
  const addH = hour < startH ? startH - hour : 24 - hour + startH;
  return dueMs + addH * 3600 * 1000;
}

/** Copy natural pt-BR (corpo do template utility a aprovar na Meta). */
export function buildProactiveCopy(input: { nomeEmpresa?: string; nomeCliente?: string; seed?: number }): string {
  const empresa = input.nomeEmpresa || 'nossa equipe';
  const nome = input.nomeCliente ? `, ${input.nomeCliente.split(' ')[0]}` : '';
  const variantes = [
    `Oi${nome}, tudo bem? Aqui é da ${empresa}. Vi que sua experiência com a gente não foi como deveria e queria muito entender o que aconteceu para resolver para você. Me conta? Se preferir, posso te passar para uma pessoa da equipe.`,
    `Olá${nome}, sou da ${empresa}. Sinto muito que não tenhamos atendido suas expectativas. Posso ajudar a resolver o que ficou pendente? É só me responder por aqui — ou, se preferir, chamo alguém da equipe para falar com você.`,
    `Oi${nome}, aqui é da ${empresa}. Recebemos seu retorno e não queremos deixar isso sem solução. O que a gente pode fazer para corrigir? Responda por aqui ou peça para falar com uma pessoa, como preferir.`,
  ];
  return variantes[Math.abs(input.seed ?? 0) % variantes.length];
}

export async function ensureOutreachSchema(db?: WaDb) {
  await ensureWhatsappSchema(db);
  await dbOf(db).exec(`CREATE TABLE IF NOT EXISTS whatsapp_proactive_outreach (
    id TEXT PRIMARY KEY, review_id TEXT NOT NULL UNIQUE, empresa_id TEXT NOT NULL,
    customer_phone TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'outro',
    status TEXT NOT NULL DEFAULT 'pending', reason TEXT,
    review_created_at TEXT NOT NULL, due_at TEXT NOT NULL,
    sent_at TEXT, wa_message_id TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
}

export async function scheduleProactiveOutreach(input: {
  reviewId: string | number; empresaId: string; customerPhone: string;
  rating: number; reviewCreatedAt?: string; consent?: boolean;
}, db?: WaDb, env: NodeJS.ProcessEnv = process.env) {
  if (!proactiveEnabled(env)) return { ok: false, reason: 'gate_disabled' as const };
  if (input.rating > 3 || !input.customerPhone) return { ok: false, reason: 'not_eligible' as const };
  if (input.consent !== true) return { ok: false, reason: 'no_consent' as const };
  const d = dbOf(db);
  await ensureOutreachSchema(d);
  const existing = await d.get('SELECT id, status FROM whatsapp_proactive_outreach WHERE review_id = ?', [String(input.reviewId)]);
  if (existing) return { ok: true, duplicate: true as const, status: existing.status };
  const createdMs = input.reviewCreatedAt ? Date.parse(input.reviewCreatedAt) : Date.now();
  const dueMs = businessHoursAdjust(createdMs + OUTREACH_DELAY_MS, env);
  const nowIso = new Date().toISOString();
  await d.run(`INSERT INTO whatsapp_proactive_outreach
    (id, review_id, empresa_id, customer_phone, category, status, review_created_at, due_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'outro', 'pending', ?, ?, ?, ?)`,
    [uid(), String(input.reviewId), input.empresaId, input.customerPhone,
     new Date(createdMs).toISOString(), new Date(dueMs).toISOString(), nowIso, nowIso]);
  return { ok: true, duplicate: false as const, dueAt: new Date(dueMs).toISOString() };
}

type SendFn = typeof sendWhatsapp;

export async function processDueProactiveOutreach(
  nowMs: number = Date.now(), db?: WaDb, env: NodeJS.ProcessEnv = process.env,
  sendFn: SendFn = sendWhatsapp,
) {
  // Gate desligado: nem DDL, nem leitura de fila, nem envio.
  if (!proactiveEnabled(env)) return [];
  const d = dbOf(db);
  await ensureOutreachSchema(d);
  const due = await d.all(
    "SELECT * FROM whatsapp_proactive_outreach WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC LIMIT 100",
    [new Date(nowMs).toISOString()]);
  const results: any[] = [];
  for (const row of due || []) {
    // Reivindica a linha antes de qualquer efeito: outra rodada/instancia
    // que tambem a leu encontra status != 'pending' e nao dispara.
    const claim = await d.run(
      "UPDATE whatsapp_proactive_outreach SET status = 'processing', updated_at = ? WHERE id = ? AND status = 'pending'",
      [new Date(nowMs).toISOString(), row.id]).catch(() => ({ changes: 0 }));
    if (!claim || Number(claim.changes) !== 1) continue;
    const finish = async (status: string, reason: string, extra: Record<string, unknown> = {}) => {
      await d.run('UPDATE whatsapp_proactive_outreach SET status = ?, reason = ?, updated_at = ? WHERE id = ?',
        [status, reason, new Date(nowMs).toISOString(), row.id]);
      await audit(row.empresa_id, `whatsapp.proactive_${status}`, { review_id: row.review_id, reason, ...extra }, null, d).catch(() => {});
      results.push({ review_id: row.review_id, status, reason });
    };
    try {
      const pend = await d.get('SELECT * FROM whatsapp_pendencias WHERE empresa_id = ? AND customer_phone = ?',
        [row.empresa_id, row.customer_phone]).catch(() => undefined);
      if (pend && Number(pend.opt_out) === 1) { await finish('cancelled', 'opt_out'); continue; }
      if (pend && Number(pend.human_requested) === 1) { await finish('escalated', 'human_requested'); continue; }
      const lastInbound = pend?.last_inbound_at ? Date.parse(pend.last_inbound_at) : NaN;
      if (Number.isFinite(lastInbound) && lastInbound > Date.parse(row.review_created_at)) {
        await finish('replied', 'customer_contacted_first'); continue;
      }
      // Consentimento explicito gravado na review + sinal de tratada.
      // Coluna ausente (schema antigo) = sem consentimento: falha fechado.
      let rev: any;
      try { rev = await d.get('SELECT treated_at, proactive_consent FROM reviews WHERE id = ?', [row.review_id]); }
      catch { rev = undefined; }
      if (!rev || Number(rev.proactive_consent) !== 1) { await finish('cancelled', 'no_explicit_consent'); continue; }
      if (rev.treated_at) { await finish('resolved', 'review_treated'); continue; }

      const templateName = (env.WHATSAPP_PROACTIVE_TEMPLATE || '').trim();
      if (!templateName) { await finish('escalated', 'template_not_configured'); continue; }

      // Quota: contagem mensal de outreach enviados por empresa (limite
      // configuravel; alem dela, sendWhatsapp aplica a cota proativa
      // por plano de whatsapp_usage_monthly).
      const limit = Number(env.FILTRA_DOT_PROACTIVE_MONTHLY_LIMIT ?? 0);
      if (limit > 0) {
        const month = new Date(nowMs).toISOString().slice(0, 7);
        const sent = await d.all(
          "SELECT id FROM whatsapp_proactive_outreach WHERE empresa_id = ? AND status = 'sent' AND sent_at >= ?",
          [row.empresa_id, `${month}-01T00:00:00.000Z`]).catch(() => []);
        if ((sent || []).length >= limit) { await finish('escalated', 'monthly_limit_reached'); continue; }
      }

      const empresa = await d.get('SELECT nome_empresa FROM empresas WHERE id = ?', [row.empresa_id]).catch(() => undefined);
      const copy = buildProactiveCopy({ nomeEmpresa: empresa?.nome_empresa, seed: Number(row.review_id) || 0 });
      const sent = await sendFn({
        empresaId: row.empresa_id, to: row.customer_phone, category: 'outro',
        templateName, templateLanguage: env.WHATSAPP_PROACTIVE_TEMPLATE_LANG || 'pt_BR',
        text: copy,
      }, d);
      if ((sent as any)?.ok) {
        await d.run('UPDATE whatsapp_proactive_outreach SET status = ?, sent_at = ?, wa_message_id = ?, updated_at = ? WHERE id = ?',
          ['sent', new Date(nowMs).toISOString(), (sent as any).waMessageId || null, new Date(nowMs).toISOString(), row.id]);
        await audit(row.empresa_id, 'whatsapp.proactive_sent', { review_id: row.review_id, template: templateName }, null, d).catch(() => {});
        results.push({ review_id: row.review_id, status: 'sent', reason: 'template_sent' });
      } else {
        await finish('escalated', `send_blocked:${(sent as any)?.reason || 'unknown'}`);
      }
    } catch (e: any) {
      // Nunca deixa a linha presa em 'processing' nem propaga para a rodada.
      await finish('escalated', `error:${String(e?.message || e).slice(0, 120)}`).catch(() => {});
    }
  }
  return results;
}
