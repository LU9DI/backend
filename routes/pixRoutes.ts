/**
 * Mercado Pago: Pix avulso/agendado/recorrente + webhook.
 */
import type { Express, Request, Response } from 'express';
import type { Database } from 'sqlite';
import { getDb } from '../lib/db.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import {
  mpConfigured,
  mpPublicKey,
  mpTransparentReady,
  mpTokenMode,
  createTransparentPayment,
  createPixAvulso,
  createPixAgendado,
  createPixRecorrente,
  getPayment,
  getPreapproval,
  getAuthorizedPayment,
  parseExternalRef,
  verifyMpWebhookSignature,
  planoAmountReais,
} from '../lib/mercadopago.js';
import { resolvePlano } from '../stripeBilling.js';
import { activatePlan, blockEmpresa, stackedExpiryIso } from '../services/billingService.js';
import { checkoutLimiter, transparentCheckoutLimiter } from '../lib/rateLimits.js';
import {
  amountMatchesCents,
  isSafeProviderId,
  pixPollToken,
  pixPollTokenValid,
} from '../lib/securityGuards.js';
import { logWebhookEvent } from '../lib/opsLog.js';
import { claimPaymentCaptureOnce, completePaymentCapture, releasePaymentCapture } from '../lib/paymentEvents.js';
import { empresaInformadaPertenceAoToken } from '../lib/auth.js';
import { createFiscalDocumentForPayment } from '../lib/fiscal.js';

async function ensurePixTables(db: Database) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS pix_payments (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      empresa_id TEXT,
      plano_key TEXT,
      amount DOUBLE PRECISION,
      status TEXT,
      qr_code TEXT,
      qr_code_base64 TEXT,
      ticket_url TEXT,
      external_reference TEXT,
      expires_at TEXT,
      preapproval_id TEXT,
      init_point TEXT,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL
    )
  `);
  try {
    await db.exec(`CREATE INDEX IF NOT EXISTS idx_pix_empresa ON pix_payments(empresa_id)`);
    await db.exec(`CREATE INDEX IF NOT EXISTS idx_pix_status ON pix_payments(status)`);
  } catch {
    /* ok */
  }
  try {
    const cols = (await db.all(`PRAGMA table_info(empresas)`)).map((c: any) => c.name);
    if (!cols.includes('payment_gateway')) {
      await db.exec(`ALTER TABLE empresas ADD COLUMN payment_gateway TEXT`);
    }
    if (!cols.includes('mp_preapproval_id')) {
      await db.exec(`ALTER TABLE empresas ADD COLUMN mp_preapproval_id TEXT`);
    }
    if (!cols.includes('billing_cycle')) {
      await db.exec(`ALTER TABLE empresas ADD COLUMN billing_cycle TEXT`);
    }
  } catch (e: any) {
    console.warn('[pix] ensure colunas empresas:', e?.message || e);
  }
}

/** INSERT que funciona em SQLite e Postgres (sem INSERT OR REPLACE). */
async function upsertPixPayment(
  db: Database,
  row: {
    id: string;
    kind: string;
    empresa_id: string | null;
    plano_key: string;
    amount: number;
    status: string;
    qr_code?: string | null;
    qr_code_base64?: string | null;
    ticket_url?: string | null;
    external_reference?: string | null;
    expires_at?: string | null;
    preapproval_id?: string | null;
    init_point?: string | null;
  }
) {
  const now = new Date().toISOString();
  try {
    await db.run(
      `INSERT INTO pix_payments
        (id, kind, empresa_id, plano_key, amount, status, qr_code, qr_code_base64, ticket_url,
         external_reference, expires_at, preapproval_id, init_point, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.kind,
        row.empresa_id,
        row.plano_key,
        row.amount,
        row.status,
        row.qr_code || null,
        row.qr_code_base64 || null,
        row.ticket_url || null,
        row.external_reference || null,
        row.expires_at || null,
        row.preapproval_id || null,
        row.init_point || null,
        now,
        now,
      ]
    );
  } catch {
    await db.run(
      `UPDATE pix_payments SET
         status = ?, qr_code = COALESCE(?, qr_code), qr_code_base64 = COALESCE(?, qr_code_base64),
         ticket_url = COALESCE(?, ticket_url), updated_at = ?
       WHERE id = ?`,
      [row.status, row.qr_code || null, row.qr_code_base64 || null, row.ticket_url || null, now, row.id]
    );
  }
}

async function activateFromPix(
  db: Database,
  opts: {
    empresaId: string;
    planoKey: string | null;
    paymentId?: string | null;
    preapprovalId?: string | null;
  }
) {
  if (!opts.paymentId) return activateFromPixInternal(db, opts);
  const claimed = await claimPaymentCaptureOnce(db, 'mercadopago', String(opts.paymentId));
  if (!claimed) return { plan: resolvePlano(opts.planoKey || '')?.planDb, duplicate: true };
  try {
    const result = await activateFromPixInternal(db, opts);
    await completePaymentCapture(db, 'mercadopago', String(opts.paymentId));
    return result;
  } catch (error) {
    await releasePaymentCapture(db, 'mercadopago', String(opts.paymentId));
    throw error;
  }
}

async function activateFromPixInternal(
  db: Database,
  opts: {
    empresaId: string;
    planoKey: string | null;
    paymentId?: string | null;
    preapprovalId?: string | null;
  }
) {
  const plano = resolvePlano(opts.planoKey || '');
  if (!plano) throw new Error('Plano do pagamento MP não resolvível — ativação recusada.');
  if (
    (opts as any).amount !== null &&
    (opts as any).amount !== undefined &&
    !amountMatchesCents((opts as any).amount, plano.unitAmount)
  ) {
    throw new Error('Valor do pagamento MP diverge do plano — ativação recusada.');
  }
  if ((opts as any).currency && String((opts as any).currency).toUpperCase() !== 'BRL') {
    throw new Error('Moeda do pagamento MP diverge (esperado BRL) — ativação recusada.');
  }
  const days = plano.interval === 'year' ? 365 : 30;
  const exp = new Date(await stackedExpiryIso(db, opts.empresaId, days));

  const paymentReference = opts.preapprovalId
    ? `mp_preapproval:${opts.preapprovalId}`
    : opts.paymentId
      ? `mp_pix:${opts.paymentId}`
      : `mp_pix:unknown`;
  await activatePlan(
    db,
    opts.empresaId,
    plano.planDb,
    null,
    paymentReference,
    exp.toISOString()
  );
  if (opts.paymentId || opts.preapprovalId) {
    await createFiscalDocumentForPayment(
      db,
      opts.empresaId,
      paymentReference,
      Number(planoAmountReais(plano as any) || 0)
    );
  }

  await db.run(
    `UPDATE empresas SET payment_gateway = 'mercadopago', billing_cycle = ? WHERE id = ?`,
    [plano.interval === 'year' ? 'year' : 'month', opts.empresaId]
  );
  if (opts.preapprovalId) {
    await db.run(`UPDATE empresas SET mp_preapproval_id = ? WHERE id = ?`, [
      opts.preapprovalId,
      opts.empresaId,
    ]);
  }

  return { plan: plano.planDb, expira_em: exp.toISOString() };
}

export function mountPixRoutes(app: Express) {
  app.get('/api/mp/config', (req, res) => {
    const planoKey = String(req.query.plano || '').trim();
    const plano = planoKey ? resolvePlano(planoKey) : null;
    res.json({
      configured: mpConfigured(),
      transparent_ready: mpTransparentReady(),
      public_key: mpPublicKey() || null,
      token_mode: mpTokenMode(),
      provider: 'mercadopago',
      amount: plano ? planoAmountReais(plano) : null,
      plano_label: plano?.label || null,
      currency: 'BRL',
      modes: ['transparente', 'avulso', 'agendado', 'recorrente'],
    });
  });

  app.get('/api/pix/status', (_req, res) => {
    res.json({
      configured: mpConfigured(),
      transparent_ready: mpTransparentReady(),
      public_key: Boolean(mpPublicKey()),
      token_mode: mpTokenMode(),
      provider: 'mercadopago',
      modes: ['avulso', 'agendado', 'recorrente'],
      endpoints: {
        avulso: 'POST /api/pix/avulso',
        agendado: 'POST /api/pix/agendado',
        recorrente: 'POST /api/pix/recorrente',
        poll: 'GET /api/pix/payment/:id',
        webhook: 'POST /api/webhook/mercadopago',
      },
      dica:
        mpTokenMode() === 'live'
          ? 'Token de PRODUÇÃO ativo.'
          : mpTokenMode() === 'test'
            ? 'Token de TESTE ativo.'
            : 'Defina MP_ACCESS_TOKEN (Access Token, não Public Key).',
    });
  });

  app.post(
    '/api/mp/process-payment',
    transparentCheckoutLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      if (!mpConfigured()) {
        return res.status(503).json({
          error: 'Mercado Pago não configurado. Defina MP_ACCESS_TOKEN no Render.',
        });
      }
      const plano = String(req.body?.plano || '').trim();
      if (!resolvePlano(plano)) return res.status(400).json({ error: 'Plano inválido.' });

      const formData = req.body?.formData || req.body?.form_data || req.body;
      if (!formData || typeof formData !== 'object') {
        return res.status(400).json({ error: 'formData do Brick é obrigatório.' });
      }

      const empresaId = req.body?.empresa_id ? String(req.body.empresa_id) : null;
      if (!empresaId) {
        return res.status(400).json({
          error: 'empresa_id obrigatório. Faça login (ou renove) antes do checkout.',
          code: 'EMPRESA_REQUIRED',
        });
      }
      if (!empresaInformadaPertenceAoToken(req, empresaId)) {
        return res.status(403).json({ error: 'empresa_id não pertence à sessão autenticada.' });
      }
      const emp = await getDb().get(`SELECT id FROM empresas WHERE id = ?`, [empresaId]);
      if (!emp) return res.status(404).json({ error: 'Empresa não encontrada.' });

      try {
        const created = await createTransparentPayment({
          planoKey: plano,
          empresaId,
          formData,
        });

        const db = getDb();
        await ensurePixTables(db);
        await upsertPixPayment(db, {
          id: created.paymentId,
          kind: 'transparente',
          empresa_id: empresaId,
          plano_key: plano,
          amount: created.amount,
          status: created.status,
          qr_code: created.qrCode,
          qr_code_base64: created.qrCodeBase64,
          ticket_url: created.ticketUrl,
          external_reference: created.externalReference,
        });

        // 'authorized' ainda não é pagamento liquidado: só 'approved' ativa,
        // conferindo valor/moeda remotos contra o plano (não contra si mesmo).
        if (created.status === 'approved' && empresaId) {
          await activateFromPix(db, {
            empresaId,
            planoKey: plano,
            paymentId: created.paymentId,
            amount: created.remoteAmount,
            currency: created.remoteCurrency,
          } as any);
        }

        res.json({
          success: true,
          kind: 'transparente',
          payment_id: created.paymentId,
          status: created.status,
          status_detail: created.statusDetail,
          amount: created.amount,
          plano: created.planoLabel,
          payment_method_id: created.paymentMethodId,
          qr_code: created.qrCode,
          qr_code_base64: created.qrCodeBase64,
          copia_e_cola: created.qrCode,
          ticket_url: created.ticketUrl,
          approved: created.status === 'approved',
          poll_url: `/api/pix/payment/${created.paymentId}`,
          poll_token: pixPollToken(created.paymentId),
        });
      } catch (e: any) {
        console.error('[pix] process-payment', e?.message || e, e?.body);
        throw e;
      }
    })
  );

  app.post(
    '/api/pix/avulso',
    checkoutLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      if (!mpConfigured()) {
        return res.status(503).json({
          error: 'Pix não configurado. Defina MP_ACCESS_TOKEN no Render (Access Token).',
        });
      }
      const plano = String(req.body?.plano || '').trim();
      if (!resolvePlano(plano)) return res.status(400).json({ error: 'Plano inválido.' });

      const empresaId = req.body?.empresa_id ? String(req.body.empresa_id) : null;
      if (!empresaId) {
        return res.status(400).json({
          error: 'empresa_id obrigatório. Faça login (ou renove) antes do checkout.',
          code: 'EMPRESA_REQUIRED',
        });
      }
      if (!empresaInformadaPertenceAoToken(req, empresaId)) {
        return res.status(403).json({ error: 'empresa_id não pertence à sessão autenticada.' });
      }
      const emp = await getDb().get(`SELECT id FROM empresas WHERE id = ?`, [empresaId]);
      if (!emp) return res.status(404).json({ error: 'Empresa não encontrada.' });

      try {
        const created = await createPixAvulso({
          planoKey: plano,
          empresaId,
          email: req.body?.email ? String(req.body.email) : null,
          nomePagador: req.body?.nome ? String(req.body.nome) : null,
          cpf: req.body?.cpf ? String(req.body.cpf) : null,
        });

        const db = getDb();
        await ensurePixTables(db);
        await upsertPixPayment(db, {
          id: created.paymentId,
          kind: 'avulso',
          empresa_id: empresaId,
          plano_key: plano,
          amount: created.amount,
          status: created.status,
          qr_code: created.qrCode,
          qr_code_base64: created.qrCodeBase64,
          ticket_url: created.ticketUrl,
          external_reference: created.externalReference,
          expires_at: created.expiresAt,
        });

        res.json({
          success: true,
          kind: 'avulso',
          payment_id: created.paymentId,
          status: created.status,
          amount: created.amount,
          plano: created.planoLabel,
          qr_code: created.qrCode,
          qr_code_base64: created.qrCodeBase64,
          copia_e_cola: created.qrCode,
          ticket_url: created.ticketUrl,
          expires_at: created.expiresAt,
          poll_url: `/api/pix/payment/${created.paymentId}`,
          poll_token: pixPollToken(created.paymentId),
        });
      } catch (e: any) {
        console.error('[pix] avulso falhou:', e?.message || e);
        if (e?.body) console.error('[pix] MP body:', JSON.stringify(e.body).slice(0, 800));
        throw e;
      }
    })
  );

  app.post(
    '/api/pix/agendado',
    checkoutLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      if (!mpConfigured()) {
        return res.status(503).json({ error: 'Pix não configurado (MP_ACCESS_TOKEN).' });
      }
      const plano = String(req.body?.plano || '').trim();
      if (!resolvePlano(plano)) return res.status(400).json({ error: 'Plano inválido.' });
      const venceEm = String(req.body?.vence_em || req.body?.date || '').trim();
      if (!venceEm) {
        return res.status(400).json({
          error: 'Informe vence_em (ISO 8601), ex: 2026-09-20T23:59:00.000-03:00',
        });
      }

      const empresaId = req.body?.empresa_id ? String(req.body.empresa_id) : null;
      if (!empresaId) {
        return res.status(400).json({
          error: 'empresa_id obrigatório. Faça login (ou renove) antes do checkout.',
          code: 'EMPRESA_REQUIRED',
        });
      }
      if (!empresaInformadaPertenceAoToken(req, empresaId)) {
        return res.status(403).json({ error: 'empresa_id não pertence à sessão autenticada.' });
      }
      const emp = await getDb().get(`SELECT id FROM empresas WHERE id = ?`, [empresaId]);
      if (!emp) return res.status(404).json({ error: 'Empresa não encontrada.' });
      try {
        const created = await createPixAgendado({
          planoKey: plano,
          empresaId,
          email: req.body?.email ? String(req.body.email) : null,
          nomePagador: req.body?.nome ? String(req.body.nome) : null,
          venceEmIso: venceEm,
        });

        const db = getDb();
        await ensurePixTables(db);
        await upsertPixPayment(db, {
          id: created.paymentId,
          kind: 'agendado',
          empresa_id: empresaId,
          plano_key: plano,
          amount: created.amount,
          status: created.status,
          qr_code: created.qrCode,
          qr_code_base64: created.qrCodeBase64,
          ticket_url: created.ticketUrl,
          external_reference: created.externalReference,
          expires_at: created.expiresAt,
        });

        res.json({
          success: true,
          kind: 'agendado',
          payment_id: created.paymentId,
          status: created.status,
          amount: created.amount,
          plano: created.planoLabel,
          qr_code: created.qrCode,
          qr_code_base64: created.qrCodeBase64,
          copia_e_cola: created.qrCode,
          ticket_url: created.ticketUrl,
          expires_at: created.expiresAt,
          poll_url: `/api/pix/payment/${created.paymentId}`,
          poll_token: pixPollToken(created.paymentId),
        });
      } catch (e: any) {
        console.error('[pix] agendado falhou:', e?.message || e);
        throw e;
      }
    })
  );

  app.post(
    '/api/pix/recorrente',
    checkoutLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      if (!mpConfigured()) {
        return res.status(503).json({ error: 'Pix não configurado (MP_ACCESS_TOKEN).' });
      }
      const plano = String(req.body?.plano || '').trim();
      if (!resolvePlano(plano)) return res.status(400).json({ error: 'Plano inválido.' });
      const email = req.body?.email ? String(req.body.email).trim() : '';
      if (!email || !email.includes('@')) {
        return res.status(400).json({
          error: 'E-mail do pagador é obrigatório para assinatura recorrente.',
        });
      }

      const empresaId = req.body?.empresa_id ? String(req.body.empresa_id) : null;
      if (!empresaId) {
        return res.status(400).json({
          error: 'empresa_id obrigatório. Faça login (ou renove) antes do checkout.',
          code: 'EMPRESA_REQUIRED',
        });
      }
      if (!empresaInformadaPertenceAoToken(req, empresaId)) {
        return res.status(403).json({ error: 'empresa_id não pertence à sessão autenticada.' });
      }
      const emp = await getDb().get(`SELECT id FROM empresas WHERE id = ?`, [empresaId]);
      if (!emp) return res.status(404).json({ error: 'Empresa não encontrada.' });
      try {
        const created = await createPixRecorrente({
          planoKey: plano,
          empresaId,
          email,
        });

        const db = getDb();
        await ensurePixTables(db);
        await upsertPixPayment(db, {
          id: created.preapprovalId,
          kind: 'recorrente',
          empresa_id: empresaId,
          plano_key: plano,
          amount: created.amount,
          status: created.status,
          external_reference: created.externalReference,
          preapproval_id: created.preapprovalId,
          init_point: created.initPoint,
        });

        res.json({
          success: true,
          kind: 'recorrente',
          preapproval_id: created.preapprovalId,
          init_point: created.initPoint,
          status: created.status,
          amount: created.amount,
          plano: created.planoLabel,
          frequency: created.frequency,
          frequency_type: created.frequencyType,
          authorize_url: created.initPoint,
        });
      } catch (e: any) {
        console.error('[pix] recorrente falhou:', e?.message || e);
        throw e;
      }
    })
  );

  app.get(
    '/api/pix/payment/:id',
    checkoutLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      if (!mpConfigured()) {
        return res.status(503).json({ error: 'Pix não configurado.' });
      }
      const id = String(req.params.id);
      if (!isSafeProviderId(id)) return res.status(400).json({ error: 'id inválido.' });
      const db = getDb();
      await ensurePixTables(db);

      // Polling público NUNCA ativa plano nem vaza QR/empresa/valor:
      // detalhe só com poll_token da criação ou JWT da própria empresa.
      const record = await db.get(
        `SELECT empresa_id, plano_key, amount, status FROM pix_payments WHERE id = ?`,
        [id]
      );
      const pollToken = String(req.headers['x-poll-token'] || req.query.poll_token || '');
      const autorizado =
        pixPollTokenValid(id, pollToken) ||
        Boolean(record?.empresa_id && empresaInformadaPertenceAoToken(req, String(record.empresa_id)));

      let remote: any;
      try {
        remote = await getPayment(id);
      } catch {
        try {
          remote = await getPreapproval(id);
          return res.json({
            id,
            kind: 'recorrente',
            status: remote.status,
            approved: false,
            ...(autorizado
              ? { preapproval: true, init_point: remote.init_point || remote.sandbox_init_point }
              : {}),
          });
        } catch {
          return res.status(404).json({ error: 'Pagamento não encontrado' });
        }
      }

      const status = String(remote.status || '');
      await db.run(`UPDATE pix_payments SET status = ?, updated_at = ? WHERE id = ?`, [
        status,
        new Date().toISOString(),
        id,
      ]);

      if (!autorizado) {
        return res.json({ id, status, approved: status === 'approved' });
      }
      const poi = remote.point_of_interaction?.transaction_data || {};
      res.json({
        id,
        status,
        status_detail: remote.status_detail,
        amount: remote.transaction_amount,
        qr_code: poi.qr_code || null,
        copia_e_cola: poi.qr_code || null,
        approved: status === 'approved',
      });
    })
  );

  app.post(
    '/api/webhook/mercadopago',
    asyncHandler(async (req: Request, res: Response) => {
      const db = getDb();
      await ensurePixTables(db);

      const body = req.body || {};
      const type = String(body.type || body.action || body.topic || '');
      const topic = String(req.query.topic || body.topic || type || '');
      // O id assinado no manifest é o data.id da query (ou do body);
      // processar outro id (query.id trocado) é replay com id trocado.
      const signedId = String(
        (req.query as any)['data.id'] || body.data?.id || (body as any)['data.id'] || ''
      ).trim();
      const bodyId = String(body.data?.id || body.id || '').trim();
      const queryId = String(req.query.id || '').trim();
      const dataId = signedId || bodyId || queryId;

      const xSig = (req.headers['x-signature'] as string) || '';
      const xReq = (req.headers['x-request-id'] as string) || '';

      const webhookSecret = process.env.MP_WEBHOOK_SECRET?.trim();
      if (process.env.NODE_ENV === 'production' && !webhookSecret) {
        return res.status(503).json({ error: 'Webhook Mercado Pago não configurado.' });
      }
      if (webhookSecret && !xSig) {
        return res.status(401).json({ error: 'Assinatura ausente' });
      }
      if (webhookSecret && xSig) {
        const okSig = verifyMpWebhookSignature({
          xSignature: xSig,
          xRequestId: xReq,
          dataId: signedId || null,
        });
        if (!okSig) {
          await logWebhookEvent(db, {
            source: 'mercadopago',
            event_type: type || 'unknown',
            status: 'error',
            detail: 'assinatura inválida',
          });
          return res.status(401).json({ error: 'Assinatura inválida' });
        }
        if (queryId && signedId && queryId !== signedId) {
          return res.status(401).json({ error: 'id divergente do assinado' });
        }
      }

      try {
        // Ciclos da recorrência: cada cobrança gera um authorized_payment
        // (claim por payment do ciclo — mês 2+ renova, sem duplicate eterno).
        if (topic.includes('subscription_authorized_payment') || type.includes('subscription_authorized_payment')) {
          if (!dataId || !isSafeProviderId(dataId)) return res.json({ ok: true, action: 'no_id' });
          const authorized = await getAuthorizedPayment(dataId);
          const preapprovalId = String(authorized.preapproval_id || '');
          const paymentId = String(authorized.payment?.id || authorized.payment_id || '');
          const authStatus = String(authorized.status || '');
          if (!preapprovalId || !paymentId) {
            return res.json({ ok: true, action: 'authorized_payment_sem_vinculo' });
          }
          const record = await db.get(
            `SELECT empresa_id, plano_key, amount FROM pix_payments WHERE preapproval_id = ? OR id = ?`,
            [preapprovalId, preapprovalId]
          );
          if (!record?.empresa_id || !record?.plano_key) {
            return res.json({ ok: true, action: 'preapproval_sem_registro' });
          }
          const remote = await getPayment(paymentId);
          const status = String(remote.status || '');
          if (status === 'approved' && (authStatus === 'processed' || authStatus === 'approved' || !authStatus)) {
            const result = await activateFromPix(db, {
              empresaId: String(record.empresa_id),
              planoKey: String(record.plano_key),
              paymentId,
              preapprovalId,
              amount: remote.transaction_amount,
              currency: remote.currency_id,
            } as any);
            return res.json({ ok: true, action: 'activate_cycle', ...result });
          }
          return res.json({ ok: true, action: 'cycle_status', status });
        }

        // Preapproval autorizado NÃO é cobrança: não ativa antes do
        // primeiro authorized_payment aprovado.
        if (topic.includes('subscription_preapproval') || type.includes('subscription_preapproval')) {
          return res.json({ ok: true, action: 'preapproval_aguardando_cobranca' });
        }

        if (
          topic.includes('payment') ||
          type.includes('payment') ||
          type === 'payment.updated' ||
          type === 'payment.created'
        ) {
          const paymentId = dataId;
          if (!paymentId || !isSafeProviderId(paymentId)) return res.json({ ok: true, action: 'no_id' });

          const remote = await getPayment(paymentId);
          const status = String(remote.status || '');
          const parsed = parseExternalRef(remote.external_reference);
          const record = await db.get(
            `SELECT empresa_id, plano_key, amount FROM pix_payments WHERE id = ?`,
            [paymentId]
          );
          // Registro do servidor manda; metadata/external_reference só
          // conferem. Sem registro, não ativa (fail-closed).
          const empresaId = record?.empresa_id || null;
          const planoKey = record?.plano_key || null;
          const metaEmpresa = remote.metadata?.empresa_id || parsed.empresaId || null;
          if (empresaId && metaEmpresa && String(metaEmpresa) !== String(empresaId)) {
            return res.json({ ok: true, action: 'empresa_divergente' });
          }

          await db.run(`UPDATE pix_payments SET status = ?, updated_at = ? WHERE id = ?`, [
            status,
            new Date().toISOString(),
            paymentId,
          ]);

          if (status === 'approved' && empresaId && planoKey) {
            const result = await activateFromPix(db, {
              empresaId: String(empresaId),
              planoKey: String(planoKey),
              paymentId,
              amount: remote.transaction_amount,
              currency: remote.currency_id,
            } as any);
            await logWebhookEvent(db, {
              source: 'mercadopago',
              event_type: type || topic,
              status: 'ok',
              detail: `activate ${empresaId} ${result.plan}`,
            });
            return res.json({ ok: true, action: 'activate', ...result });
          }

          if (['refunded', 'charged_back'].includes(status) && empresaId) {
            // Refund parcial não derruba; e só bloqueia se este pagamento
            // é a referência vigente da empresa.
            const refunded = Number(remote.transaction_amount_refunded || 0);
            const total = Number(remote.transaction_amount || 0);
            const parcial = status === 'refunded' && refunded > 0 && total > 0 && refunded < total;
            const emp = await db.get(
              `SELECT stripe_subscription_id FROM empresas WHERE id = ?`,
              [String(empresaId)]
            );
            const vigente =
              String(emp?.stripe_subscription_id || '') === `mp_pix:${paymentId}` ||
              String(emp?.stripe_subscription_id || '').startsWith('mp_preapproval:');
            if (!parcial && vigente) {
              await blockEmpresa(db, String(empresaId), { notify: true, tipo: 'assinatura' });
              return res.json({ ok: true, action: 'block' });
            }
            return res.json({ ok: true, action: parcial ? 'refund_parcial' : 'refund_sem_vigencia' });
          }

          await logWebhookEvent(db, {
            source: 'mercadopago',
            event_type: type || topic,
            status: 'ok',
            detail: `status=${status}`,
          });
          return res.json({ ok: true, action: 'status', status });
        }

        await logWebhookEvent(db, {
          source: 'mercadopago',
          event_type: type || topic || 'unknown',
          status: 'ok',
          detail: 'ignored',
        });
        return res.json({ ok: true, action: 'ignored' });
      } catch (e: any) {
        console.error('[mp webhook]', e?.message || e);
        await logWebhookEvent(db, {
          source: 'mercadopago',
          event_type: type || 'error',
          status: 'error',
          detail: String(e?.message || e).slice(0, 400),
        });
        return res.status(500).json({ error: 'webhook_error' });
      }
    })
  );
}
