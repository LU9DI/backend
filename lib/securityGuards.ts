/**
 * Guards de segurança compartilhados (produção LU9DI/backend).
 *
 * Funções puras e testáveis usadas pelas rotas de pagamento/auth/push/jobs.
 * Nenhuma delas lê segredos além dos nomes de env explicitamente citados
 * (ADMIN_EMAIL para e-mail reservado; PIX_POLL_SECRET/JWT_SECRET como
 * chave HMAC do token de polling — o valor nunca é retornado/logado).
 */
import crypto from 'crypto';

/**
 * ID de provedor (PayPal order, MP payment/preapproval) seguro para
 * interpolar em path de API autenticada com a credencial do lojista.
 * Sem isto, `../../payments/captures/X/refund?x=` vira path traversal
 * contra a API do provedor (refund com a credencial da Filtra).
 * Retorna o segmento já percent-encoded; lança em qualquer outro formato.
 */
export function safeProviderPathSegment(id: string): string {
  const raw = String(id || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(raw)) {
    throw new Error('Identificador de pagamento inválido.');
  }
  return encodeURIComponent(raw);
}

export function isSafeProviderId(id: unknown): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(String(id || '').trim());
}

/** Valor monetário (string "109.90" ou number) confere com centavos esperados. */
export function amountMatchesCents(
  amount: string | number | null | undefined,
  expectedCents: number
): boolean {
  if (amount === null || amount === undefined || amount === '') return false;
  const n = typeof amount === 'number' ? amount : Number(String(amount).replace(',', '.'));
  if (!Number.isFinite(n)) return false;
  return Math.round(n * 100) === Math.round(expectedCents);
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * E-mail do admin da plataforma é reservado: nenhum cadastro público
 * (trial/lead) pode registrá-lo. Sem ADMIN_EMAIL configurado, nada é
 * reservado por esta via (a concessão de admin em produção exige
 * empresa_id='admin', nunca igualdade de e-mail).
 */
export function isReservedAdminEmail(email: string): boolean {
  const admin = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (!admin) return false;
  return String(email || '').trim().toLowerCase() === admin;
}

/**
 * Autorização de jobs/cron: somente header (Bearer ou x-jobs-secret),
 * comparação em tempo constante. Segredo em query string (`?secret=`)
 * vaza para logs de proxy/histórico e não é mais aceito.
 * Sem JOBS_SECRET: fail-closed em produção.
 */
export function jobsAuthorized(
  headers: Record<string, string | string[] | undefined>,
  opts?: { secret?: string; isProd?: boolean }
): boolean {
  const secret = (opts?.secret ?? process.env.JOBS_SECRET ?? '').trim();
  const isProd = opts?.isProd ?? process.env.NODE_ENV === 'production';
  if (!secret) return !isProd;
  const auth = String(headers['authorization'] || '');
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const supplied = String(headers['x-jobs-secret'] || '');
  return timingSafeEqualStr(bearer, secret) || timingSafeEqualStr(supplied, secret);
}

/**
 * Allowlist de endpoints Web Push (SSRF): só os push services reais
 * (FCM/Google, Mozilla, Apple, WNS), HTTPS, sem credencial, sem porta
 * customizada e sem IP literal. Subscription fora da lista nunca é chamada.
 */
const PUSH_HOST_SUFFIXES = [
  '.push.services.mozilla.com',
  '.notify.windows.com',
  '.push.apple.com',
];
const PUSH_HOSTS = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com',
]);

export function pushEndpointAllowed(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(String(endpoint || ''));
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  const host = url.hostname.toLowerCase();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) return false;
  if (PUSH_HOSTS.has(host)) return true;
  return PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * Token opaco de polling do Pix: HMAC do payment id. Quem criou o
 * pagamento recebe o token; polling sem token e sem JWT da própria
 * empresa só enxerga status mínimo (sem QR/empresa/valor).
 */
function pixPollKey(): string {
  return (
    process.env.PIX_POLL_SECRET?.trim() ||
    process.env.JWT_SECRET?.trim() ||
    'filtra-pix-poll-dev'
  );
}

export function pixPollToken(paymentId: string): string {
  return crypto
    .createHmac('sha256', pixPollKey())
    .update(`pix-poll:${String(paymentId)}`)
    .digest('base64url')
    .slice(0, 43);
}

export function pixPollTokenValid(paymentId: string, token: string | null | undefined): boolean {
  if (!token) return false;
  return timingSafeEqualStr(String(token), pixPollToken(paymentId));
}

/**
 * CSRF (cookie SameSite=None): requisição mutante autenticada por cookie
 * precisa vir de origem permitida. Bearer não é credencial ambiente e
 * não passa por aqui (quem chama decide). Sem Origin, aceita apenas
 * Sec-Fetch-Site same-origin/same-site/none; em dev, localhost.
 */
export function csrfOriginAllowed(opts: {
  origin?: string | null;
  referer?: string | null;
  secFetchSite?: string | null;
  allowlist: string[];
  isProd: boolean;
}): boolean {
  const origin = String(opts.origin || '').trim().replace(/\/$/, '');
  if (origin) {
    if (opts.allowlist.includes(origin)) return true;
    if (!opts.isProd && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
    return false;
  }
  const referer = String(opts.referer || '').trim();
  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      return csrfOriginAllowed({ ...opts, origin: refOrigin, referer: null });
    } catch {
      return false;
    }
  }
  const site = String(opts.secFetchSite || '').trim().toLowerCase();
  if (site === 'same-origin' || site === 'same-site' || site === 'none') return true;
  // Sem Origin/Referer/Sec-Fetch: cliente não-navegador com cookie.
  // Em produção, fail-closed; o front real sempre envia Origin em POST.
  return !opts.isProd;
}

/**
 * Refund/reversal PayPal: resource.id é o id do refund, não do capture.
 * O capture original vem do link rel="up" (.../captures/{captureId})
 * ou de supplementary_data.related_ids.
 */
export function extractPayPalCaptureIdFromRefund(resource: any): string | null {
  const related =
    resource?.supplementary_data?.related_ids?.capture_id ||
    resource?.supplementary_data?.related_ids?.captureId ||
    null;
  if (related && isSafeProviderId(related)) return String(related);
  const links = Array.isArray(resource?.links) ? resource.links : [];
  for (const link of links) {
    if (String(link?.rel || '').toLowerCase() !== 'up') continue;
    const href = String(link?.href || '');
    const m = href.match(/\/captures\/([A-Za-z0-9_-]+)(?:[/?#]|$)/);
    if (m) return m[1];
  }
  return null;
}

/** Frescor do ts da assinatura MP (segundos ou ms): janela de ±5 min. */
export function mpSignatureFresh(ts: string | number, nowMs: number = Date.now()): boolean {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return false;
  const tsMs = n < 1e12 ? n * 1000 : n;
  return Math.abs(nowMs - tsMs) <= 5 * 60 * 1000;
}
