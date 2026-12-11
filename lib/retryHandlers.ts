/**
 * Handlers registrados na fila de retry.
 */
import { registerRetryHandler } from './retryQueue.js';
import { getDb } from './db.js';
import {
  capturePayPalOrder,
  parseCustomId,
  parsePlanoFromInvoiceId,
  getPayPalOrderSummary,
} from './paypal.js';
import {
  getPayment,
  getPreapproval,
  getAuthorizedPayment,
  parseExternalRef,
  mpConfigured,
} from './mercadopago.js';
import { resolvePlano } from '../stripeBilling.js';
import { activatePlan, blockEmpresa, stackedExpiryIso } from '../services/billingService.js';
import {
  claimPaymentCaptureOnce,
  completePaymentCapture,
  releasePaymentCapture,
} from './paymentEvents.js';
import { amountMatchesCents, extractPayPalCaptureIdFromRefund } from './securityGuards.js';
import { enviarEmail, enviarEmailAquisicao } from './mailer.js';
import { logWebhookEvent } from './opsLog.js';
import { sendN8nWebhook } from './n8n.js';
import { processAcquisitionEmail } from './acquisitionEngine.js';

async function activatePayPal(
  empresaId: string,
  planoKey: string | null,
  captureId?: string | null,
  orderId?: string | null,
  amount?: string | number | null
) {
  const planoCheck = resolvePlano(planoKey || '');
  if (planoCheck && amount !== null && amount !== undefined && !amountMatchesCents(amount, planoCheck.unitAmount)) {
    throw new Error('retry PayPal: valor diverge do plano');
  }
  const db = getDb();
  const plano = resolvePlano(planoKey || '');
  if (!plano) throw new Error('retry PayPal: plano não resolvível');
  if (amount !== null && amount !== undefined && !amountMatchesCents(amount, plano.unitAmount)) {
    throw new Error('retry PayPal: valor diverge do plano');
  }
  const days = plano.interval === 'year' ? 365 : 30;
  const exp = new Date(await stackedExpiryIso(db, empresaId, days));
  await activatePlan(
    db,
    empresaId,
    plano.planDb,
    null,
    `paypal:${captureId || orderId || 'retry'}`,
    exp.toISOString()
  );
  try {
    const cols = (await db.all(`PRAGMA table_info(empresas)`)).map((c: any) => c.name);
    if (!cols.includes('payment_gateway')) {
      await db.exec(`ALTER TABLE empresas ADD COLUMN payment_gateway TEXT`);
    }
    if (!cols.includes('billing_cycle')) {
      await db.exec(`ALTER TABLE empresas ADD COLUMN billing_cycle TEXT`);
    }
    await db.run(`UPDATE empresas SET payment_gateway = 'paypal', billing_cycle = ? WHERE id = ?`, [
      plano.interval === 'year' ? 'year' : 'month',
      empresaId,
    ]);
  } catch {
    /* */
  }
}

async function activateFromMp(
  empresaId: string,
  planoKey: string | null,
  paymentId?: string | null,
  preapprovalId?: string | null,
  amount?: string | number | null
) {
  const db = getDb();
  const plano = resolvePlano(planoKey || '');
  if (!plano) throw new Error('retry MP: plano não resolvível');
  if (amount !== null && amount !== undefined && !amountMatchesCents(amount, plano.unitAmount)) {
    throw new Error('retry MP: valor diverge do plano');
  }
  const days = plano.interval === 'year' ? 365 : 30;
  const exp = new Date(await stackedExpiryIso(db, empresaId, days));
  await activatePlan(
    db,
    empresaId,
    plano.planDb,
    null,
    preapprovalId
      ? `mp_preapproval:${preapprovalId}`
      : paymentId
        ? `mp_pix:${paymentId}`
        : `mp_pix:retry`,
    exp.toISOString()
  );
  try {
    const cols = (await db.all(`PRAGMA table_info(empresas)`)).map((c: any) => c.name);
    if (!cols.includes('payment_gateway')) {
      await db.exec(`ALTER TABLE empresas ADD COLUMN payment_gateway TEXT`);
    }
    if (!cols.includes('billing_cycle')) {
      await db.exec(`ALTER TABLE empresas ADD COLUMN billing_cycle TEXT`);
    }
    if (!cols.includes('mp_preapproval_id')) {
      await db.exec(`ALTER TABLE empresas ADD COLUMN mp_preapproval_id TEXT`);
    }
    await db.run(
      `UPDATE empresas SET payment_gateway = 'mercadopago_pix', billing_cycle = ? WHERE id = ?`,
      [plano.interval === 'year' ? 'year' : 'month', empresaId]
    );
    if (preapprovalId) {
      await db.run(`UPDATE empresas SET mp_preapproval_id = ? WHERE id = ?`, [
        preapprovalId,
        empresaId,
      ]);
    }
  } catch {
    /* */
  }
}

async function withCaptureClaim<T>(
  source: string,
  captureId: string | null | undefined,
  fn: () => Promise<T>
): Promise<T | { duplicate: true }> {
  if (!captureId) throw new Error('retry: capture/payment id ausente');
  const db = getDb();
  const claimed = await claimPaymentCaptureOnce(db, source, String(captureId));
  if (!claimed) return { duplicate: true };
  try {
    const result = await fn();
    await completePaymentCapture(db, source, String(captureId));
    return result;
  } catch (e) {
    await releasePaymentCapture(db, source, String(captureId));
    throw e;
  }
}

export function registerAllRetryHandlers() {
  registerRetryHandler('paypal_webhook', async (payload) => {
    const eventType = String(payload.event_type || '');
    const resource = payload.resource || {};

    if (eventType === 'PAYMENT.CAPTURE.COMPLETED') {
      let customId = resource.custom_id || null;
      let orderId = resource.supplementary_data?.related_ids?.order_id || null;
      let invoiceId = resource.invoice_id || null;
      const captureId = resource.id || null;

      if (orderId && (!customId || !invoiceId)) {
        const order = await getPayPalOrderSummary(String(orderId));
        customId = customId || order.customId;
        invoiceId = invoiceId || order.invoiceId;
      }

      const parsed = parseCustomId(customId);
      const planoKey = parsed.planoKey || parsePlanoFromInvoiceId(invoiceId);
      if (!parsed.empresaId || !planoKey) throw new Error('paypal_webhook: empresa/plano ausente no retry');
      await withCaptureClaim('paypal', captureId, () =>
        activatePayPal(parsed.empresaId!, planoKey, captureId, orderId, resource.amount?.value ?? null)
      );
      return;
    }

    if (
      eventType === 'CHECKOUT.ORDER.APPROVED' ||
      eventType === 'CHECKOUT.ORDER.COMPLETED'
    ) {
      const orderId = resource.id;
      if (!orderId) throw new Error('order id ausente');
      const cap = await capturePayPalOrder(String(orderId));
      if (String(cap.captureStatus || cap.status || '').toUpperCase() !== 'COMPLETED') {
        throw new Error(`capture ainda não liquidado (${cap.captureStatus || cap.status})`);
      }
      const parsed = parseCustomId(cap.customId);
      if (!parsed.empresaId) throw new Error('empresa ausente após capture');
      await withCaptureClaim('paypal', cap.captureId, () =>
        activatePayPal(
          parsed.empresaId!,
          parsed.planoKey || parsePlanoFromInvoiceId(cap.invoiceId),
          cap.captureId,
          String(orderId),
          cap.amount
        )
      );
      return;
    }

    if (
      eventType === 'PAYMENT.CAPTURE.REFUNDED' ||
      eventType === 'PAYMENT.CAPTURE.REVERSED'
    ) {
      const captureId = extractPayPalCaptureIdFromRefund(resource);
      let empresaId: string | null = null;
      if (captureId) {
        const row = await getDb().get(
          `SELECT id FROM empresas WHERE stripe_subscription_id = ?`,
          [`paypal:${captureId}`]
        );
        empresaId = row?.id || null;
      }
      if (!empresaId) return; // refund sem ativação vigente: nada a bloquear
      await blockEmpresa(getDb(), empresaId, { notify: true, tipo: 'assinatura' });
      return;
    }
  });

  registerRetryHandler('capture_paypal', async (payload) => {
    const orderId = String(payload.order_id || '');
    if (!orderId) throw new Error('order_id obrigatório');
    const cap = await capturePayPalOrder(orderId);
    if (String(cap.captureStatus || cap.status || '').toUpperCase() !== 'COMPLETED') {
      throw new Error(`capture ainda não liquidado (${cap.captureStatus || cap.status})`);
    }
    // Empresa/plano só da ordem (custom_id), nunca do payload do retry.
    const parsed = parseCustomId(cap.customId);
    if (!parsed.empresaId) throw new Error('empresa_id ausente na ordem');
    await withCaptureClaim('paypal', cap.captureId, () =>
      activatePayPal(
        parsed.empresaId!,
        parsed.planoKey || parsePlanoFromInvoiceId(cap.invoiceId),
        cap.captureId,
        orderId,
        cap.amount
      )
    );
  });

  /** Reprocessa webhook Mercado Pago (payment / preapproval / ciclos). */
  registerRetryHandler('mp_webhook', async (payload) => {
    if (!mpConfigured()) throw new Error('MP_ACCESS_TOKEN ausente');
    const body = payload.body || payload;
    const query = payload.query || {};
    const type = String(body.type || body.action || body.topic || query.topic || '');
    const topic = String(query.topic || type || '');
    const dataId = String(
      body.data?.id || body.id || query['data.id'] || query.id || body['data.id'] || ''
    ).trim();
    const db = getDb();

    // Ciclo da recorrência: claim pelo payment do ciclo (renova mês 2+).
    if (topic.includes('subscription_authorized_payment') || type.includes('subscription_authorized_payment')) {
      if (!dataId) throw new Error('mp_webhook: authorized_payment id ausente');
      const authorized = await getAuthorizedPayment(dataId);
      const preapprovalId = String(authorized.preapproval_id || '');
      const paymentId = String(authorized.payment?.id || authorized.payment_id || '');
      if (!preapprovalId || !paymentId) throw new Error('mp_webhook: authorized_payment sem vínculo');
      const record = await db
        .get(`SELECT empresa_id, plano_key FROM pix_payments WHERE preapproval_id = ? OR id = ?`, [
          preapprovalId,
          preapprovalId,
        ])
        .catch(() => null);
      if (!record?.empresa_id || !record?.plano_key) {
        throw new Error('mp_webhook: preapproval sem registro do servidor');
      }
      const remote = await getPayment(paymentId);
      if (String(remote.status || '') !== 'approved') {
        throw new Error(`mp ciclo ainda não aprovado (${remote.status})`);
      }
      await withCaptureClaim('mercadopago', paymentId, () =>
        activateFromMp(
          String(record.empresa_id),
          String(record.plano_key),
          paymentId,
          preapprovalId,
          remote.transaction_amount
        )
      );
      return;
    }

    if (topic.includes('subscription_preapproval') || type.includes('subscription_preapproval')) {
      // Autorizado não é cobrado: ativação só no authorized_payment.
      const preId = dataId;
      if (!preId) throw new Error('mp_webhook: preapproval id ausente');
      const remote = await getPreapproval(preId);
      const status = String(remote.status || '');
      if (status === 'cancelled' || status === 'paused') {
        const record = await db
          .get(`SELECT empresa_id FROM pix_payments WHERE preapproval_id = ? OR id = ?`, [preId, preId])
          .catch(() => null);
        if (record?.empresa_id) {
          await blockEmpresa(db, String(record.empresa_id), { notify: true, tipo: 'cancelamento' });
        }
      }
      return;
    }

    const paymentId = dataId;
    if (!paymentId) throw new Error('mp_webhook: payment id ausente');
    const remote = await getPayment(paymentId);
    const status = String(remote.status || '');
    const record = await db
      .get(`SELECT empresa_id, plano_key FROM pix_payments WHERE id = ?`, [paymentId])
      .catch(() => null);
    const empresaId = record?.empresa_id || null;
    const planoKey = record?.plano_key || null;

    if (status === 'approved') {
      if (!empresaId || !planoKey) throw new Error('mp_webhook: pagamento sem registro do servidor');
      await withCaptureClaim('mercadopago', paymentId, () =>
        activateFromMp(String(empresaId), String(planoKey), paymentId, null, remote.transaction_amount)
      );
      await logWebhookEvent(db, {
        source: 'mercadopago',
        event_type: type || 'payment_retry',
        status: 'ok',
        detail: `retry activate ${empresaId}`,
      });
      return;
    }
    if ((status === 'refunded' || status === 'charged_back') && empresaId) {
      const refunded = Number(remote.transaction_amount_refunded || 0);
      const total = Number(remote.transaction_amount || 0);
      const parcial = status === 'refunded' && refunded > 0 && total > 0 && refunded < total;
      const emp = await db.get(`SELECT stripe_subscription_id FROM empresas WHERE id = ?`, [
        String(empresaId),
      ]);
      const vigente =
        String(emp?.stripe_subscription_id || '') === `mp_pix:${paymentId}` ||
        String(emp?.stripe_subscription_id || '').startsWith('mp_preapproval:');
      if (!parcial && vigente) {
        await blockEmpresa(db, String(empresaId), { notify: true, tipo: 'assinatura' });
      }
      return;
    }
    if (status === 'pending' || status === 'in_process' || status === 'authorized') {
      throw new Error(`mp ainda não liquidado (${status})`);
    }
  });

  registerRetryHandler('acquisition_email', async (payload) => {
    const sendId = String(payload.send_id || '').trim();
    if (!sendId) throw new Error('acquisition_email: send_id obrigatório');
    await processAcquisitionEmail(sendId);
  });

  registerRetryHandler('n8n_webhook', async (payload) => {
    const event = String(payload.event || '').trim();
    if (!event) throw new Error('n8n_webhook: event obrigatório');
    const ok = await sendN8nWebhook(event, payload);
    if (!ok) throw new Error('n8n_webhook: webhook não aceitou o evento');
  });

  registerRetryHandler('email', async (payload) => {
    const to = String(payload.to || '');
    const subject = String(payload.subject || '');
    const text = String(payload.text || payload.html || '');
    if (!to || !subject) throw new Error('email inválido');
    const r = await enviarEmail({
      to,
      subject,
      text,
      html: payload.html ? String(payload.html) : undefined,
    });
    if (!r.ok) throw new Error('enviarEmail retornou ok=false');
  });

  async function sendTelegramBotMessage(chatId: string, message: string) {
    const token = String(process.env.TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_TOKEN || '').trim();
    if (!token) throw new Error('TELEGRAM_BOT_TOKEN não configurado');
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: message }),
    });
    const raw = await response.text().catch(() => '');
    let data: any = {};
    try { data = raw ? JSON.parse(raw) : {}; } catch {}
    if (!response.ok || data.ok === false) {
      throw new Error(`Telegram API HTTP ${response.status}: ${String(data?.description || raw).slice(0, 300)}`);
    }
    return { ok: true, mode: 'telegram', messageId: data?.result?.message_id ? String(data.result.message_id) : undefined };
  }

  async function sendChannel(
    channel: string,
    row: any,
    message: string,
    idempotencyKey: string,
  ): Promise<{ ok: boolean; mode?: string; messageId?: string; error?: string }> {
    if (channel === 'email') {
      const email = String(row.email || '').trim().toLowerCase();
      if (!email || !email.includes('@')) throw new Error('lead sem e-mail válido');
      return enviarEmailAquisicao({
        to: email,
        subject: 'Filtra.AI — acompanhamento inicial',
        text: message,
        idempotencyKey,
      });
    }

    if (channel === 'telegram') {
      const chatId = String(row.telegram_chat_id || '').trim();
      if (!chatId) throw new Error('lead sem Telegram conectado; use /start <lead_id> no bot');
      return sendTelegramBotMessage(chatId, message);
    }

    const phone = String(row.telefone || '').trim();
    if (!phone) throw new Error(`lead sem telefone para ${channel}`);

    const urlEnv = channel === 'whatsapp' ? 'WHATSAPP_SEND_URL' : 'WECHAT_SEND_URL';
    const url = String(process.env[urlEnv] || '').trim();
    if (!url) throw new Error(`${urlEnv} não configurado`);

    const secret = String(process.env[`${urlEnv}_SECRET`] || process.env.CHANNEL_SEND_SECRET || '').trim();
    const headers: Record<string,string> = { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey };
    if (secret) headers.Authorization = `Bearer ${secret}`;

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        channel,
        to: phone,
        message,
        idempotency_key: idempotencyKey,
        followup_id: String(row.id),
        lead_id: String(row.lead_id),
        nome_empresa: String(row.nome_empresa || ''),
      }),
    });
    const body = await response.text().catch(() => '');
    if (!response.ok) throw new Error(`${channel} HTTP ${response.status}: ${body.slice(0, 240)}`);
    let parsed: any = {};
    try { parsed = body ? JSON.parse(body) : {}; } catch {}
    return { ok: true, mode: channel, messageId: parsed.message_id || parsed.id || undefined };
  }

  registerRetryHandler('followup_send', async (payload) => {
    const db = getDb();
    const followupId = String(payload.followup_id || '');
    if (!followupId) throw new Error('followup_id obrigatório');

    const row = await db.get(`
      SELECT f.*, l.email, l.telefone, l.telegram_chat_id, l.nome_empresa
      FROM lead_followups f
      LEFT JOIN leads l ON l.id = f.lead_id
      WHERE f.id = ?
    `, [followupId]);

    if (!row) throw new Error('follow-up não encontrado');
    if (row.status === 'sent') return;
    if (!['approved', 'failed'].includes(String(row.status))) {
      if (row.status === 'sending') return;
      throw new Error(`follow-up não autorizado: ${row.status}`);
    }

    const channel = String(row.channel || payload.channel || 'email').trim().toLowerCase();
    if (!['email', 'whatsapp', 'telegram', 'wechat'].includes(channel)) {
      throw new Error(`canal não suportado: ${channel}`);
    }

    const sendKey = `send:${followupId}`;
    const reserved = await db.run(
      `UPDATE lead_followups
       SET status = 'sending',
           send_idempotency_key = ?,
           retry_count = COALESCE(retry_count, 0) + 1,
           updated_at = CURRENT_TIMESTAMP,
           last_error = NULL
       WHERE id = ? AND status IN ('approved','failed')`,
      [sendKey, followupId]
    );
    if (!reserved?.changes) {
      const current = await db.get('SELECT status FROM lead_followups WHERE id = ?', [followupId]);
      if (current?.status === 'sent' || current?.status === 'sending') return;
      throw new Error('follow-up não pôde reservar o envio');
    }

    try {
      const result = await sendChannel(channel, row, String(row.draft || ''), sendKey);
      if (!result?.ok) throw new Error(result?.error || 'falha no envio');
      await db.run(
        `UPDATE lead_followups
         SET status = 'sent',
             sent_at = CURRENT_TIMESTAMP,
             message_id = ?,
             failed_at = NULL,
             last_error = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = 'sending'`,
        [result.messageId || null, followupId]
      );
    } catch (e: any) {
      const err = String(e?.message || e).slice(0, 500);
      await db.run(
        `UPDATE lead_followups
         SET status = 'failed', failed_at = CURRENT_TIMESTAMP, last_error = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = 'sending'`,
        [err, followupId]
      );
      throw e;
    }
  });

  registerRetryHandler('generic', async (payload) => {
    if (payload?.throw) throw new Error(String(payload.throw));
  });
}
