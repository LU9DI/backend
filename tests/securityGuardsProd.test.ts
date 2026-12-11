/**
 * Regressão dos críticos/altos portados para o backend de produção
 * (LU9DI/backend): traversal PayPal/MP, jobs ?secret, push SSRF,
 * GET Pix público, CSRF, refund, frescor MP, e-mail admin reservado.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  amountMatchesCents,
  csrfOriginAllowed,
  extractPayPalCaptureIdFromRefund,
  isReservedAdminEmail,
  jobsAuthorized,
  mpSignatureFresh,
  pixPollToken,
  pixPollTokenValid,
  pushEndpointAllowed,
  safeProviderPathSegment,
} from '../lib/securityGuards.js';
import { isPlatformAdminPrincipal } from '../lib/auth.js';

function src(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
}

test('traversal em id de provedor é recusado antes da chamada autenticada', () => {
  assert.throws(() => safeProviderPathSegment('../../payments/captures/CAP123/refund?x='));
  assert.throws(() => safeProviderPathSegment('123/../../preapproval/abc'));
  assert.throws(() => safeProviderPathSegment(''));
  assert.equal(safeProviderPathSegment('5O190127TN364715T'), '5O190127TN364715T');
  assert.equal(safeProviderPathSegment('123456789'), '123456789');
  // libs usam o guard nos paths interpolados
  assert.match(src('lib/paypal.ts'), /orders\/\$\{safeProviderPathSegment\(orderId\)\}\/capture/);
  assert.match(src('lib/mercadopago.ts'), /payments\/\$\{safeProviderPathSegment\(paymentId\)\}/);
  assert.match(src('lib/mercadopago.ts'), /preapproval\/\$\{safeProviderPathSegment\(id\)\}/);
});

test('valor confere em centavos contra o plano', () => {
  assert.equal(amountMatchesCents('109.90', 10990), true);
  assert.equal(amountMatchesCents(109.9, 10990), true);
  assert.equal(amountMatchesCents('69.90', 10990), false);
  assert.equal(amountMatchesCents(null, 10990), false);
  assert.equal(amountMatchesCents('', 10990), false);
});

test('jobs: segredo só em header, fail-closed em produção', () => {
  const secret = 'segredo-de-teste';
  assert.equal(jobsAuthorized({ authorization: `Bearer ${secret}` }, { secret, isProd: true }), true);
  assert.equal(jobsAuthorized({ 'x-jobs-secret': secret }, { secret, isProd: true }), true);
  assert.equal(jobsAuthorized({}, { secret, isProd: true }), false);
  assert.equal(jobsAuthorized({ authorization: 'Bearer errado' }, { secret, isProd: true }), false);
  assert.equal(jobsAuthorized({}, { secret: '', isProd: true }), false);
  assert.doesNotMatch(src('routes/jobsRoutes.ts'), /query\.secret/);
});

test('push: allowlist de push services bloqueia SSRF', () => {
  assert.equal(pushEndpointAllowed('https://fcm.googleapis.com/fcm/send/abc'), true);
  assert.equal(pushEndpointAllowed('https://updates.push.services.mozilla.com/wpush/v2/abc'), true);
  assert.equal(pushEndpointAllowed('https://web.push.apple.com/Q123'), true);
  assert.equal(pushEndpointAllowed('https://evil.example.com/hook'), false);
  assert.equal(pushEndpointAllowed('http://fcm.googleapis.com/fcm/send/abc'), false);
  assert.equal(pushEndpointAllowed('https://169.254.169.254/latest/meta-data'), false);
  assert.equal(pushEndpointAllowed('https://fcm.googleapis.com:8443/fcm/send/abc'), false);
  assert.equal(pushEndpointAllowed('https://user:pass@fcm.googleapis.com/fcm/send/abc'), false);
});

test('poll token do Pix é opaco e vinculado ao pagamento', () => {
  const token = pixPollToken('123456');
  assert.equal(pixPollTokenValid('123456', token), true);
  assert.equal(pixPollTokenValid('654321', token), false);
  assert.equal(pixPollTokenValid('123456', 'forjado'), false);
  assert.equal(pixPollTokenValid('123456', null), false);
});

test('CSRF: origem cross-site recusada, allowlist e same-origin aceitas', () => {
  const allowlist = ['https://filtraai.com'];
  assert.equal(
    csrfOriginAllowed({ origin: 'https://evil.example.com', allowlist, isProd: true }),
    false
  );
  assert.equal(csrfOriginAllowed({ origin: 'https://filtraai.com', allowlist, isProd: true }), true);
  assert.equal(csrfOriginAllowed({ secFetchSite: 'same-origin', allowlist, isProd: true }), true);
  assert.equal(csrfOriginAllowed({ secFetchSite: 'cross-site', allowlist, isProd: true }), false);
  assert.equal(csrfOriginAllowed({ allowlist, isProd: true }), false);
  assert.equal(
    csrfOriginAllowed({ origin: 'http://localhost:3000', allowlist, isProd: false }),
    true
  );
});

test('refund PayPal resolve o capture original pelo link rel=up', () => {
  const resource = {
    id: 'REFUND123',
    links: [
      { rel: 'self', href: 'https://api-m.paypal.com/v2/payments/refunds/REFUND123' },
      { rel: 'up', href: 'https://api-m.paypal.com/v2/payments/captures/CAP987' },
    ],
  };
  assert.equal(extractPayPalCaptureIdFromRefund(resource), 'CAP987');
  assert.equal(extractPayPalCaptureIdFromRefund({ id: 'REFUND123', links: [] }), null);
});

test('assinatura MP exige frescor de ±5 min', () => {
  const now = Date.now();
  assert.equal(mpSignatureFresh(String(Math.floor(now / 1000)), now), true);
  assert.equal(mpSignatureFresh(String(Math.floor((now - 10 * 60 * 1000) / 1000)), now), false);
  assert.equal(mpSignatureFresh('abc', now), false);
});

test('e-mail admin é reservado no cadastro público', () => {
  const prev = process.env.ADMIN_EMAIL;
  process.env.ADMIN_EMAIL = 'Admin@Exemplo.test';
  try {
    assert.equal(isReservedAdminEmail('admin@exemplo.test'), true);
    assert.equal(isReservedAdminEmail('outro@exemplo.test'), false);
  } finally {
    if (prev === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = prev;
  }
});

test('token billing nunca é admin de plataforma', () => {
  assert.equal(
    isPlatformAdminPrincipal({ empresa_id: 'admin', platform_admin: true, scope: 'billing' }),
    false
  );
  assert.equal(isPlatformAdminPrincipal({ empresa_id: 'admin' }), true);
});

test('rotas de pagamento não têm fallback silencioso para plano pro', () => {
  for (const file of [
    'routes/paypalRoutes.ts',
    'routes/pixRoutes.ts',
    'lib/retryHandlers.ts',
    'stripeRoutes.ts',
  ]) {
    assert.doesNotMatch(src(file), /resolvePlano\([^)]*\|\| 'pro'\)/, file);
  }
});

test('capture PayPal exige COMPLETED do capture e GET Pix não ativa', () => {
  assert.match(src('routes/paypalRoutes.ts'), /captureStatus !== 'COMPLETED'/);
  assert.doesNotMatch(src('routes/paypalRoutes.ts'), /st !== 'COMPLETED' && st !== 'APPROVED'/);
  const pix = src('routes/pixRoutes.ts');
  const getSection = pix.slice(pix.indexOf("'/api/pix/payment/:id'"), pix.indexOf("'/api/webhook/mercadopago'"));
  assert.doesNotMatch(getSection, /activateFromPix/);
  assert.match(pix, /subscription_authorized_payment/);
  assert.match(pix, /preapproval_aguardando_cobranca/);
});

test('mailer nunca loga o corpo do e-mail (link de reset)', () => {
  assert.doesNotMatch(src('lib/mailer.ts'), /console\.log\(opts\.text\)/);
});

test('trial em produção nasce pendente de verificação de e-mail', () => {
  const trial = src('services/trialService.ts');
  assert.match(trial, /trial_pending/);
  assert.match(trial, /verificarTrialEmail/);
  assert.match(trial, /isReservedAdminEmail/);
});

test('checkout exige empresa vinculada (sem órfão) nos gateways', () => {
  for (const file of [
    'routes/paypalRoutes.ts',
    'routes/pixRoutes.ts',
    'stripeRoutes.ts',
    'routes/wechatRoutes.ts',
  ]) {
    assert.match(src(file), /EMPRESA_REQUIRED/, file);
  }
});
