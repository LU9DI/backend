/**
 * WhatsApp oficial multi-tenant do Dot (Cloud API).
 * Acesso pelo gate único do Dot; mudança de nível/pausa exige dono +
 * sessão administrativa do Dot (PIN via dotAdminSecurity, sem duplicar
 * endpoints /api/dot/admin/*). Spec: docs/spec-dot-whatsapp-oficial.md
 */
import express, { type Express, type Request } from 'express';
import { resolveDotGate } from '../services/dotAccessGate.js';
import { requireDotAdminSession } from '../services/dotAdminSecurity.js';
import {
  WA_CATEGORIES, isWaCategory, ensureWhatsappSchema, getConnection, publicConnection,
  saveConnection, disconnect, setPausedAll, listPermissions, setPermission,
  exchangeCode, sendWhatsapp, parseWebhook, verifyMetaSignature,
  whatsappConfig, listPendencias, getPendenciaDetail, getWhatsappMetrics, getWhatsappUsage,
} from '../services/whatsappOfficial.js';
import { processInboundWithDot, listDrafts, decideDraft, listActions, ensureDotEngineSchema } from '../services/whatsappDotEngine.js';
import { getDb } from '../lib/db.js';

async function access(req: Request) {
  const gate = await resolveDotGate(req, { allPlans: true });
  if (!gate.allowed || !gate.empresaId) {
    return { ok: false as const, reason: gate.reason || 'Acesso ao Dot não liberado.' };
  }
  return {
    ok: true as const, empresaId: String(gate.empresaId),
    userId: gate.userId, isOwner: gate.isOwner, plan: gate.plan,
  };
}
type Access = Extract<Awaited<ReturnType<typeof access>>, { ok: true }>;

/** Dono + sessão admin do Dot (PIN já desbloqueado em /api/dot/admin/session). */
async function requirePin(req: Request, a: Access): Promise<string | null> {
  try {
    await requireDotAdminSession(req, a.empresaId, a.userId);
    return null;
  } catch (e: any) {
    return e?.message || 'Desbloqueie o Dot com o PIN administrativo para continuar.';
  }
}

export function mountWhatsappOfficialRoutes(app: Express) {

  app.get('/api/dot/whatsapp/status', async (req, res) => {
    const a = await access(req);
    if (!a.ok) return res.status(403).json({ ok: false, error: a.reason });
    await ensureWhatsappSchema();
    res.json({
      ok: true, config: whatsappConfig(),
      connection: publicConnection(await getConnection(a.empresaId)),
      permissions: await listPermissions(a.empresaId),
      categories: WA_CATEGORIES, usage: await getWhatsappUsage(a.empresaId, a.plan),
    });
  });

  app.post('/api/dot/whatsapp/connect/callback', async (req, res) => {
    const a = await access(req);
    if (!a.ok) return res.status(403).json({ ok: false, error: a.reason });
    if (!a.isOwner) return res.status(403).json({ ok: false, error: 'Somente o responsável conecta o WhatsApp.' });
    const { code, waba_id, phone_number_id, phone_number, display_name } = req.body || {};
    if (!code || !waba_id || !phone_number_id) return res.status(400).json({ ok: false, error: 'code, waba_id e phone_number_id são obrigatórios.' });
    try {
      await ensureWhatsappSchema();
      const token = await exchangeCode(String(code));
      const connection = await saveConnection({
        empresaId: a.empresaId, wabaId: String(waba_id), phoneNumberId: String(phone_number_id),
        phoneNumber: phone_number ? String(phone_number) : null,
        displayName: display_name ? String(display_name) : null, token,
      });
      res.json({ ok: true, connection });
    } catch (e: any) {
      res.status(502).json({ ok: false, error: e?.message || 'Falha ao conectar WhatsApp.' });
    }
  });

  app.post('/api/dot/whatsapp/disconnect', async (req, res) => {
    const a = await access(req);
    if (!a.ok) return res.status(403).json({ ok: false, error: a.reason });
    if (!a.isOwner) return res.status(403).json({ ok: false, error: 'Somente o responsável desconecta.' });
    await ensureWhatsappSchema();
    await disconnect(a.empresaId);
    res.json({ ok: true });
  });

  app.put('/api/dot/whatsapp/permissions/:category', async (req, res) => {
    const a = await access(req);
    if (!a.ok) return res.status(403).json({ ok: false, error: a.reason });
    if (!a.isOwner || !a.userId) return res.status(403).json({ ok: false, error: 'Somente o responsável altera níveis.' });
    const category = String(req.params.category || '');
    if (!isWaCategory(category)) return res.status(400).json({ ok: false, error: 'Categoria inválida.', categories: WA_CATEGORIES });
    await ensureWhatsappSchema();
    const pinErr = await requirePin(req, a);
    if (pinErr) return res.status(403).json({ ok: false, error: pinErr });
    try {
      const permission = await setPermission(a.empresaId, category, {
        level: Number(req.body?.level),
        maxDiscountPct: req.body?.max_discount_pct ?? null,
        maxRefundCents: req.body?.max_refund_cents ?? null,
        paused: Boolean(req.body?.paused),
      }, a.userId);
      res.json({ ok: true, permission });
    } catch (e: any) {
      res.status(400).json({ ok: false, error: e?.message || 'Permissão inválida.' });
    }
  });

  app.post('/api/dot/whatsapp/pause', async (req, res) => {
    const a = await access(req);
    if (!a.ok) return res.status(403).json({ ok: false, error: a.reason });
    if (!a.isOwner) return res.status(403).json({ ok: false, error: 'Somente o responsável pausa.' });
    await ensureWhatsappSchema();
    const pinErr = await requirePin(req, a);
    if (pinErr) return res.status(403).json({ ok: false, error: pinErr });
    await setPausedAll(a.empresaId, Boolean(req.body?.paused));
    res.json({ ok: true, paused_all: Boolean(req.body?.paused) });
  });

  app.post('/api/dot/whatsapp/send', async (req, res) => {
    const a = await access(req);
    if (!a.ok) return res.status(403).json({ ok: false, error: a.reason });
    const { to, category, text, template_name, template_language, action_intent } = req.body || {};
    if (!to || !isWaCategory(category) || (!text && !template_name && !action_intent)) {
      return res.status(400).json({ ok: false, error: 'to, category e text/template/action_intent são obrigatórios.' });
    }
    await ensureWhatsappSchema();
    const result = await sendWhatsapp({
      empresaId: a.empresaId, to: String(to), category,
      text: text ? String(text) : undefined,
      templateName: template_name ? String(template_name) : undefined,
      templateLanguage: template_language ? String(template_language) : undefined,
      actionIntent: action_intent ? String(action_intent) : undefined, plan: a.plan,
    });
    res.status(result.ok ? 200 : 403).json(result);
  });

  /* ---------------- Pendências (leitura p/ painel) ---------------- */
  app.get('/api/dot/whatsapp/pendencias', async (req, res) => {
    const a = await access(req);
    if (!a.ok) return res.status(403).json({ ok: false, error: a.reason });
    await ensureWhatsappSchema();
    const { status, category, limit, offset } = req.query;
    if (category && !isWaCategory(String(category))) return res.status(400).json({ ok: false, error: 'Categoria inválida.' });
    res.json({ ok: true, ...(await listPendencias(a.empresaId, {
      status: status ? String(status) : undefined,
      category: category ? String(category) : undefined,
      limit: limit ? Number(limit) : undefined, offset: offset ? Number(offset) : undefined,
    })) });
  });

  app.get('/api/dot/whatsapp/pendencias/metrics', async (req, res) => {
    const a = await access(req);
    if (!a.ok) return res.status(403).json({ ok: false, error: a.reason });
    await ensureWhatsappSchema();
    res.json({ ok: true, metrics: await getWhatsappMetrics(a.empresaId, a.plan) });
  });

  app.get('/api/dot/whatsapp/pendencias/:id', async (req, res) => {
    const a = await access(req);
    if (!a.ok) return res.status(403).json({ ok: false, error: a.reason });
    await ensureWhatsappSchema();
    const detail = await getPendenciaDetail(a.empresaId, String(req.params.id || ''));
    if (!detail) return res.status(404).json({ ok: false, error: 'Pendência não encontrada.' });
    res.json({ ok: true, ...detail });
  });

  /* ---------------- Rascunhos nível 1 e ações nível 3+ ---------------- */
  app.get('/api/dot/whatsapp/drafts', async (req, res) => {
    const a = await access(req);
    if (!a.ok) return res.status(403).json({ ok: false, error: a.reason });
    await ensureDotEngineSchema(getDb() as any);
    res.json({ ok: true, drafts: await listDrafts(a.empresaId, getDb() as any) });
  });
  app.post('/api/dot/whatsapp/drafts/:id/:decision', async (req, res) => {
    const a = await access(req);
    if (!a.ok) return res.status(403).json({ ok: false, error: a.reason });
    const decision = String(req.params.decision || '');
    if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ ok: false, error: 'Decisão inválida.' });
    const result = await decideDraft(a.empresaId, String(req.params.id || ''),
      decision === 'approve', a.userId || 'responsavel', { db: getDb() as any, plan: a.plan });
    res.status(result.ok ? 200 : 403).json(result);
  });
  app.get('/api/dot/whatsapp/actions', async (req, res) => {
    const a = await access(req);
    if (!a.ok) return res.status(403).json({ ok: false, error: a.reason });
    await ensureDotEngineSchema(getDb() as any);
    res.json({ ok: true, actions: await listActions(a.empresaId, getDb() as any) });
  });

  /* ---------------- Webhook oficial ---------------- */
  app.get('/api/webhook/whatsapp', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && process.env.META_WA_VERIFY_TOKEN && token === process.env.META_WA_VERIFY_TOKEN) {
      return res.status(200).send(String(challenge || ''));
    }
    return res.status(403).send('Forbidden');
  });
  app.post('/api/webhook/whatsapp', express.raw({ type: '*/*', limit: '256kb' }), async (req, res) => {
    const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));
    if (!verifyMetaSignature(raw, req.headers['x-hub-signature-256'] as string | undefined, process.env.META_APP_SECRET)) {
      return res.status(401).json({ ok: false, error: 'Assinatura inválida.' });
    }
    let payload: any;
    try { payload = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ ok: false }); }
    await ensureWhatsappSchema();
    const results = [];
    for (const msg of parseWebhook(payload)) {
      // Motor do Dot por nível; plano da empresa define cotas/orçamento.
      const conn = await (getDb() as any).get(
        'SELECT empresa_id FROM whatsapp_connections WHERE phone_number_id = ?', [msg.phoneNumberId]).catch(() => null);
      const empresa = conn ? await (getDb() as any).get(
        'SELECT plan FROM empresas WHERE id = ?', [conn.empresa_id]).catch(() => null) : null;
      results.push(await processInboundWithDot(msg, { db: getDb() as any, plan: empresa?.plan || null }));
    }
    res.json({ ok: true, processed: results.length });
  });
}
