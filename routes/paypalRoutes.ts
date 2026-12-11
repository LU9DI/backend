/**
 * Checkout + Webhook PayPal (ativação automática + retry).
 */
import type { Express, Request, Response } from 'express';
import type { Database } from 'sqlite';
import { getDb } from '../lib/db.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import {
  paypalConfigured,
  paypalWebhookConfigured,
  createPayPalOrder,
  capturePayPalOrder,
  verifyPayPalWebhook,
  parseCustomId,
  parsePlanoFromInvoiceId,
  getPayPalOrderSummary,
} from '../lib/paypal.js';
import { resolvePlano } from '../stripeBilling.js';
import { activatePlan, blockEmpresa, stackedExpiryIso } from '../services/billingService.js';
import { checkoutLimiter } from '../lib/rateLimits.js';
import {
  amountMatchesCents,
  extractPayPalCaptureIdFromRefund,
  isSafeProviderId,
} from '../lib/securityGuards.js';
import { enqueueRetry } from '../lib/retryQueue.js';
import { empresaInformadaPertenceAoToken } from '../lib/auth.js';
import { createFiscalDocumentForPayment } from '../lib/fiscal.js';
import { claimPaymentCaptureOnce, completePaymentCapture, releasePaymentCapture } from '../lib/paymentEvents.js';

async function ensurePaypalTables(db: Database) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS paypal_webhook_events (
      event_id TEXT PRIMARY KEY,
      event_type TEXT,
      processed_at TEXT NOT NULL,
      action TEXT,
      payload_summary TEXT
    );
  `);
  await db.exec(`
    CREATE TABLE IF NOT EXISTS checkout_orders (
      order_id TEXT PRIMARY KEY,
      gateway TEXT NOT NULL,
      empresa_id TEXT NOT NULL,
      plano_key TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      currency TEXT NOT NULL,
      status TEXT,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL
    );
  `);
  const cols = (await db.all(`PRAGMA table_info(empresas)`)).map((c: any) => c.name);
  if (!cols.includes('payment_gateway')) {
    await db.exec(`ALTER TABLE empresas ADD COLUMN payment_gateway TEXT`);
  }
}

async function alreadyProcessed(db: Database, eventId: string): Promise<boolean> {
  const row = await db.get(`SELECT event_id FROM paypal_webhook_events WHERE event_id = ?`, [
    eventId,
  ]);
  return Boolean(row);
}

async function markProcessed(
  db: Database,
  eventId: string,
  eventType: string,
  action: string,
  summary?: string
) {
  await db.run(
    `INSERT OR IGNORE INTO paypal_webhook_events (event_id, event_type, processed_at, action, payload_summary)
    VALUES (?, ?, datetime('now'), ?, ?)`,
    [eventId, eventType, action, (summary || '').slice(0, 500)]
  );
}

async function activateFromPayment(
  db: Database,
  opts: {
    empresaId: string;
    planoKey: string | null;
    captureId?: string | null;
    orderId?: string | null;
    amount?: string | number | null;
  }
) {
  const plano = resolvePlano(opts.planoKey || '');
  if (!plano) throw new Error('Plano do pagamento PayPal não resolvível — ativação recusada.');
  if (
    opts.amount !== null &&
    opts.amount !== undefined &&
    opts.amount !== '' &&
    !amountMatchesCents(opts.amount, plano.unitAmount)
  ) {
    throw new Error('Valor do pagamento PayPal diverge do plano — ativação recusada.');
  }
  if ((opts as any).currency && String((opts as any).currency).toUpperCase() !== 'BRL') {
    throw new Error('Moeda do pagamento PayPal diverge (esperado BRL) — ativação recusada.');
  }
  const days = plano.interval === 'year' ? 365 : 30;
  const exp = new Date(await stackedExpiryIso(db, opts.empresaId, days));

  const paymentReference = `paypal:${opts.captureId || opts.orderId || 'unknown'}`;
  await activatePlan(
    db,
    opts.empresaId,
    plano.planDb,
    null,
    paymentReference,
    exp.toISOString()
  );
  if (opts.captureId || opts.orderId) {
    await createFiscalDocumentForPayment(
      db,
      opts.empresaId,
      paymentReference,
      Number((opts as any).amount || 0)
    );
  }

  await db.run(`UPDATE empresas SET payment_gateway = 'paypal', billing_cycle = ? WHERE id = ?`, [
    plano.interval === 'year' ? 'year' : 'month',
    opts.empresaId,
  ]);

  return { plan: plano.planDb, expira_em: exp.toISOString() };
}

export function mountPayPalRoutes(app: Express) {
  app.get('/api/paypal/status', (_req, res) => {
    res.json({
      configured: paypalConfigured(),
      webhook: paypalWebhookConfigured(),
      mode: process.env.PAYPAL_MODE || 'sandbox',
    });
  });

  app.post(
    '/api/paypal/create-order',
    checkoutLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      if (!paypalConfigured()) {
        return res.status(503).json({
          error: 'PayPal não configurado. Defina PAYPAL_CLIENT_ID e PAYPAL_CLIENT_SECRET.',
        });
      }
      const plano = String(req.body?.plano || '').trim();
      if (!resolvePlano(plano)) {
        return res.status(400).json({ error: 'Plano inválido.' });
      }
      const empresaId = req.body?.empresa_id ? String(req.body.empresa_id) : null;
      if (!empresaId) {
        // Checkout órfão captura dinheiro sem ativar ninguém: recusado.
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

      const order = await createPayPalOrder({
        planoKey: plano,
        empresaId,
        email: req.body?.email ? String(req.body.email) : null,
      });

      // Registro do servidor: capture/webhook conferem contra isto,
      // nunca contra plano/empresa vindos do cliente.
      const db = getDb();
      await ensurePaypalTables(db);
      const planoDef = resolvePlano(plano)!;
      const nowIso = new Date().toISOString();
      try {
        await db.run(
          `INSERT INTO checkout_orders (order_id, gateway, empresa_id, plano_key, amount_cents, currency, status, created_at, updated_at)
           VALUES (?, 'paypal', ?, ?, ?, 'BRL', 'created', ?, ?)`,
          [order.orderId, empresaId, planoDef.key, planoDef.unitAmount, nowIso, nowIso]
        );
      } catch {
        await db.run(
          `UPDATE checkout_orders SET empresa_id = ?, plano_key = ?, amount_cents = ?, updated_at = ? WHERE order_id = ?`,
          [empresaId, planoDef.key, planoDef.unitAmount, nowIso, order.orderId]
        );
      }

      res.json({
        success: true,
        order_id: order.orderId,
        approve_url: order.approveUrl,
        plano: order.label,
        value_monthly_ref: order.value,
        gateway: 'paypal',
      });
    })
  );

  app.post(
    '/api/paypal/capture-order',
    checkoutLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      if (!paypalConfigured()) {
        return res.status(503).json({ error: 'PayPal não configurado.' });
      }
      const orderId = String(req.body?.order_id || req.body?.orderID || '').trim();
      if (!orderId || !isSafeProviderId(orderId)) {
        return res.status(400).json({ error: 'order_id inválido.' });
      }

      const db = getDb();
      await ensurePaypalTables(db);

      try {
        // Pré-checagem ANTES de capturar: ordem órfã/divergente não
        // captura dinheiro. Empresa/plano vêm do registro do servidor
        // (checkout_orders) ou do custom_id da ordem — nunca do body.
        const summary = await getPayPalOrderSummary(orderId);
        const parsedPre = parseCustomId(summary.customId);
        const record = await db.get(
          `SELECT empresa_id, plano_key, amount_cents, currency FROM checkout_orders WHERE order_id = ?`,
          [orderId]
        );
        const empresaPre = record?.empresa_id || parsedPre.empresaId;
        const planoPre =
          record?.plano_key || parsedPre.planoKey || parsePlanoFromInvoiceId(summary.invoiceId);
        const planoDefPre = planoPre ? resolvePlano(planoPre) : null;
        if (!empresaPre || !planoDefPre) {
          return res.status(422).json({
            error: 'Ordem sem empresa/plano vinculado — capture recusado.',
            code: 'ORPHAN_ORDER',
          });
        }
        if (record && parsedPre.empresaId && String(parsedPre.empresaId) !== String(record.empresa_id)) {
          return res.status(422).json({ error: 'Ordem diverge do registro do servidor.' });
        }
        const expectedCents = record?.amount_cents ?? planoDefPre.unitAmount;
        if (summary.amount && !amountMatchesCents(summary.amount, Number(expectedCents))) {
          return res.status(422).json({ error: 'Valor da ordem diverge do plano.' });
        }
        if (summary.currency && String(summary.currency).toUpperCase() !== 'BRL') {
          return res.status(422).json({ error: 'Moeda da ordem diverge (esperado BRL).' });
        }
        const empPre = await db.get(`SELECT id FROM empresas WHERE id = ?`, [empresaPre]);
        if (!empPre) return res.status(422).json({ error: 'Empresa da ordem não encontrada.' });

        const cap = await capturePayPalOrder(orderId);
        const captureStatus = String(cap.captureStatus || cap.status || '').toUpperCase();
        if (captureStatus !== 'COMPLETED') {
          await enqueueRetry({
            jobType: 'capture_paypal',
            dedupeKey: `capture:${orderId}`,
            payload: { order_id: orderId },
            delayMs: 15_000,
          });
          return res.status(402).json({
            error: `Pagamento ainda não liquidado (${cap.captureStatus || cap.status}). Reagendado para retry.`,
            retry: true,
          });
        }

        const parsed = parseCustomId(cap.customId);
        const empresaId = String(record?.empresa_id || parsed.empresaId || empresaPre);
        const planoKey = String(
          record?.plano_key || parsed.planoKey || parsePlanoFromInvoiceId(cap.invoiceId) || planoPre
        );
        if (!cap.captureId) {
          return res.status(502).json({ error: 'Pagamento concluído sem capture_id válido.', retry: true });
        }

        const claimed = await claimPaymentCaptureOnce(db, 'paypal', String(cap.captureId));
        if (!claimed) {
          return res.json({ success: true, gateway: 'paypal', already_processed: true });
        }

        try {
          const result = await activateFromPayment(db, {
            empresaId,
            planoKey,
            captureId: cap.captureId,
            orderId,
            amount: cap.amount,
            currency: cap.currency,
          } as any);
          await completePaymentCapture(db, 'paypal', String(cap.captureId));
          res.json({
            success: true,
            gateway: 'paypal',
            ...result,
          });
        } catch (e) {
          await releasePaymentCapture(db, 'paypal', String(cap.captureId));
          throw e;
        }
      } catch (e: any) {
        await enqueueRetry({
          jobType: 'capture_paypal',
          dedupeKey: `capture:${orderId}`,
          payload: { order_id: orderId },
          delayMs: 20_000,
        }).catch(() => undefined);
        res.status(502).json({
          error: 'Falha no capture — retry enfileirado',
          retry: true,
        });
      }
    })
  );

  app.post(
    '/api/webhook/paypal',
    asyncHandler(async (req: Request, res: Response) => {
      const event = req.body;
      if (!event || typeof event !== 'object') {
        return res.status(400).json({ error: 'Body inválido' });
      }

      try {
        const ok = await verifyPayPalWebhook({
          headers: req.headers as any,
          webhookEvent: event,
        });
        if (!ok) {
          console.error('[paypal webhook] assinatura inválida');
          return res.status(400).json({ error: 'Assinatura inválida' });
        }
      } catch (e: any) {
        console.error('[paypal webhook] verify:', e?.message || e);
        return res.status(400).json({ error: e?.message || 'Falha na verificação' });
      }

      const eventId = String(event.id || '');
      const eventType = String(event.event_type || '');
      const db = getDb();
      await ensurePaypalTables(db);

      if (eventId && (await alreadyProcessed(db, eventId))) {
        return res.json({ ok: true, action: 'duplicate' });
      }

      const resource = event.resource || {};

      try {
        if (eventType === 'PAYMENT.CAPTURE.COMPLETED') {
          let customId =
            resource.custom_id ||
            resource.custom ||
            resource.supplementary_data?.related_ids?.custom_id ||
            null;
          let orderId = resource.supplementary_data?.related_ids?.order_id || null;
          let invoiceId = resource.invoice_id || null;
          const captureId = resource.id || null;

          if (orderId && (!customId || !invoiceId)) {
            try {
              const order = await getPayPalOrderSummary(String(orderId));
              customId = customId || order.customId;
              invoiceId = invoiceId || order.invoiceId;
            } catch (e: any) {
              console.warn('[paypal webhook] get order:', e?.message);
              await enqueueRetry({
                jobType: 'paypal_webhook',
                dedupeKey: eventId ? `pp:${eventId}` : undefined,
                payload: { event_type: eventType, resource, event_id: eventId },
                delayMs: 30_000,
              });
              return res.json({ ok: true, action: 'retry_enqueued' });
            }
          }

          const parsed = parseCustomId(customId);
          const record = orderId
            ? await db.get(
                `SELECT empresa_id, plano_key FROM checkout_orders WHERE order_id = ?`,
                [String(orderId)]
              )
            : null;
          const planoKey =
            record?.plano_key || parsed.planoKey || parsePlanoFromInvoiceId(invoiceId) || null;
          const empresaId = record?.empresa_id || parsed.empresaId;

          if (!empresaId || !planoKey || !resolvePlano(planoKey)) {
            await markProcessed(
              db,
              eventId,
              eventType,
              'no_empresa_ou_plano',
              JSON.stringify({ captureId, orderId, customId })
            );
            return res.json({ ok: true, action: 'no_empresa_ou_plano' });
          }

          if (!captureId) {
            return res.status(200).json({ ok: false, error: 'PAYMENT.CAPTURE.COMPLETED sem capture_id.', retry: true });
          }

          const claimed = await claimPaymentCaptureOnce(db, 'paypal', String(captureId));
          if (!claimed) {
            await markProcessed(db, eventId, eventType, 'duplicate_capture', empresaId + ' ' + captureId);
            return res.json({ ok: true, action: 'duplicate_capture' });
          }

          try {
            const result = await activateFromPayment(db, {
              empresaId,
              planoKey,
              captureId,
              orderId: orderId ? String(orderId) : null,
              amount: resource.amount?.value ?? null,
              currency: resource.amount?.currency_code ?? null,
            } as any);
            await completePaymentCapture(db, 'paypal', String(captureId));
            await markProcessed(db, eventId, eventType, 'activate', empresaId + ' ' + result.plan);
            console.log(`[paypal webhook] ativado empresa=${empresaId} plan=${result.plan}`);
            return res.json({ ok: true, action: 'activate', ...result });
          } catch (e) {
            await releasePaymentCapture(db, 'paypal', String(captureId));
            throw e;
          }
        }

        if (
          eventType === 'CHECKOUT.ORDER.APPROVED' ||
          eventType === 'CHECKOUT.ORDER.COMPLETED'
        ) {
          const orderId = resource.id;
          if (orderId && isSafeProviderId(orderId)) {
            try {
              const summary = await getPayPalOrderSummary(String(orderId));
              const parsedPre = parseCustomId(summary.customId);
              const recordPre = await db.get(
                `SELECT empresa_id, plano_key FROM checkout_orders WHERE order_id = ?`,
                [String(orderId)]
              );
              if (!(recordPre?.empresa_id || parsedPre.empresaId)) {
                await markProcessed(db, eventId, eventType, 'orphan_order_ignore');
                return res.json({ ok: true, action: 'orphan_order_ignore' });
              }
              const cap = await capturePayPalOrder(String(orderId));
              if (String(cap.captureStatus || cap.status || '').toUpperCase() !== 'COMPLETED') {
                throw new Error(`Auto-capture ainda não liquidado (${cap.captureStatus || cap.status})`);
              }
              const parsed = parseCustomId(cap.customId);
              const planoKey =
                recordPre?.plano_key || parsed.planoKey || parsePlanoFromInvoiceId(cap.invoiceId) || null;
              const empresaAuto = recordPre?.empresa_id || parsed.empresaId;
              if (empresaAuto) {
                if (!cap.captureId) throw new Error('Auto-capture concluído sem capture_id válido.');

                const claimed = await claimPaymentCaptureOnce(db, 'paypal', String(cap.captureId));
                if (!claimed) {
                  await markProcessed(db, eventId, eventType, 'duplicate_capture', empresaAuto + ' ' + cap.captureId);
                  return res.json({ ok: true, action: 'duplicate_capture' });
                }

                let result;
                try {
                  result = await activateFromPayment(db, {
                    empresaId: empresaAuto,
                    planoKey,
                    captureId: cap.captureId,
                    orderId: String(orderId),
                    amount: cap.amount,
                    currency: cap.currency,
                  } as any);
                  await completePaymentCapture(db, 'paypal', String(cap.captureId));
                } catch (e) {
                  await releasePaymentCapture(db, 'paypal', String(cap.captureId));
                  throw e;
                }
                await markProcessed(
                  db,
                  eventId,
                  eventType,
                  'capture_and_activate',
                  `${empresaAuto}`
                );
                return res.json({ ok: true, action: 'capture_and_activate', ...result });
              }
            } catch (e: any) {
              console.warn('[paypal webhook] auto-capture:', e?.message || e);
              await enqueueRetry({
                jobType: 'paypal_webhook',
                dedupeKey: eventId ? `pp:${eventId}` : `pp-order:${orderId}`,
                payload: { event_type: eventType, resource, event_id: eventId },
                delayMs: 20_000,
              });
              await markProcessed(db, eventId, eventType, 'capture_failed_retry', e?.message);
              return res.json({ ok: true, action: 'retry_enqueued' });
            }
          }
          await markProcessed(db, eventId, eventType, 'ignore');
          return res.json({ ok: true, action: 'ignore' });
        }

        if (
          eventType === 'PAYMENT.CAPTURE.REFUNDED' ||
          eventType === 'PAYMENT.CAPTURE.REVERSED'
        ) {
          // resource.id é o refund; o capture original vem do link rel=up.
          // Só bloqueia se ESTE capture é a referência vigente da empresa
          // (refund parcial/antigo não derruba período pago por outro meio).
          const captureId = extractPayPalCaptureIdFromRefund(resource);
          let empresaId: string | null = null;
          if (captureId) {
            const row = await db.get(
              `SELECT id FROM empresas WHERE stripe_subscription_id = ?`,
              [`paypal:${captureId}`]
            );
            if (row) empresaId = row.id;
          }
          if (empresaId) {
            await blockEmpresa(db, empresaId, { notify: true, tipo: 'assinatura' });
            await markProcessed(db, eventId, eventType, 'block_refund', empresaId);
            return res.json({ ok: true, action: 'block_refund' });
          }
          await markProcessed(db, eventId, eventType, 'refund_sem_ativacao_vigente');
          return res.json({ ok: true, action: 'refund_sem_ativacao_vigente' });
        }

        await markProcessed(db, eventId || `na-${Date.now()}`, eventType, 'ignore');
        return res.json({ ok: true, action: 'ignore', event_type: eventType });
      } catch (e: any) {
        console.error('[paypal webhook] process:', e?.message || e);
        try {
          await enqueueRetry({
            jobType: 'paypal_webhook',
            dedupeKey: eventId ? `pp:${eventId}` : undefined,
            payload: {
              event_type: eventType,
              resource,
              event_id: eventId,
            },
            delayMs: 30_000,
          });
        } catch (qe: any) {
          console.error('[paypal webhook] enqueue falhou:', qe?.message);
        }
        return res.status(200).json({ ok: false, error: e?.message || 'process error', retry: true });
      }
    })
  );
}
