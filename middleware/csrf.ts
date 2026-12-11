/**
 * CSRF: cookie de sessão é SameSite=None em produção (front em outro
 * domínio), então POST cross-site com form simples chegava autenticado.
 * Mutação autenticada por cookie exige Origin/Referer da allowlist
 * (mesma do CORS) ou Sec-Fetch-Site same-origin.
 *
 * Não se aplica a: métodos seguros, Bearer (não é credencial ambiente),
 * webhooks de provedor, login e rotas públicas que não confiam no cookie.
 */
import type { Request, Response, NextFunction } from 'express';
import { allowedOrigins } from '../lib/cors.js';
import { csrfOriginAllowed } from '../lib/securityGuards.js';

const EXEMPT_PREFIXES = [
  '/api/webhook/',
  '/api/auth/login',
  '/api/admin/login',
  '/api/lead',
  '/api/trial/ativar',
  '/api/public/',
  '/mcp',
];

export function csrfProtection(req: Request, res: Response, next: NextFunction) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();

  const path = req.path || '';
  if (EXEMPT_PREFIXES.some((prefix) => path.startsWith(prefix))) return next();

  const authHeader = String(req.headers['authorization'] || '');
  if (authHeader.startsWith('Bearer ')) return next();

  const hasCookie = Boolean(
    (req as any).cookies?.saas_auth_token || (req as any).cookies?.auth_token
  );
  if (!hasCookie) return next();

  const ok = csrfOriginAllowed({
    origin: req.headers['origin'] as string | undefined,
    referer: req.headers['referer'] as string | undefined,
    secFetchSite: req.headers['sec-fetch-site'] as string | undefined,
    allowlist: allowedOrigins(),
    isProd: process.env.NODE_ENV === 'production',
  });
  if (!ok) {
    return res.status(403).json({ error: 'Origem não permitida.', code: 'CSRF_ORIGIN' });
  }
  return next();
}
