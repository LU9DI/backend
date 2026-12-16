/**
 * JWT + cookies de sessão (com rotação de chave).
 */
import type { Request, Response, NextFunction } from 'express';
import {
  requireJwtSecret as _require,
  signAccessToken,
  verifyAccessToken,
  type JwtPayload,
} from './jwtKeys.js';
import { getDb } from './db.js';
import { empresaTemAcesso } from '../services/billingService.js';
import { isProductionRuntime } from './env.js';



export const COOKIE_NAME = 'saas_auth_token';
const isProd = isProductionRuntime();

export { signAccessToken, verifyAccessToken };
export type { JwtPayload };

export function cookieBaseOptions() {
  const domain = process.env.COOKIE_DOMAIN?.trim() || undefined;
  return {
    httpOnly: true,
    secure: isProd || process.env.COOKIE_SECURE === 'true',
    sameSite: (isProd || process.env.COOKIE_SAMESITE === 'none' ? 'none' : 'lax') as
      | 'none'
      | 'lax'
      | 'strict',
    path: '/',
    ...(domain ? { domain } : {}),
  };
}

export function requireJwtSecret(): string {
  return _require();
}

export function setAuthCookie(res: Response, token: string) {
  const opts = {
    ...cookieBaseOptions(),
    maxAge: 24 * 60 * 60 * 1000,
  };
  res.cookie(COOKIE_NAME, token, opts);
  res.cookie('auth_token', token, opts);
}

export function clearAuthCookie(res: Response) {
  const base = cookieBaseOptions();
  res.clearCookie(COOKIE_NAME, base);
  res.clearCookie('auth_token', base);
}

/**
 * JWT fase 2: encerramento do Bearer legado (cookie httpOnly é o caminho).
 * Compatível por padrão: sem env, Bearer continua aceito, mas cada uso é
 * contado e logado (máx. 1 log/min, sem o token) para medir clientes legados.
 * Corte: JWT_LEGACY_BEARER_UNTIL=<ISO 8601> — após a data, Bearer sem cookie
 * é recusado. JWT_LEGACY_BEARER_DISABLED=true recusa de imediato.
 * Data inválida não quebra clientes: aceita e avisa (corrigir a env).
 */
let legacyBearerUses = 0;
let legacyBearerLastLogMs = 0;
let legacyBearerWarnedInvalidUntil = false;

export function legacyBearerUseCount(): number {
  return legacyBearerUses;
}

export function legacyBearerAllowed(now: Date = new Date()): boolean {
  if (process.env.JWT_LEGACY_BEARER_DISABLED === 'true') return false;
  const until = process.env.JWT_LEGACY_BEARER_UNTIL?.trim();
  if (!until) return true;
  const cutoffMs = Date.parse(until);
  if (Number.isNaN(cutoffMs)) {
    if (!legacyBearerWarnedInvalidUntil) {
      legacyBearerWarnedInvalidUntil = true;
      console.warn('[jwt-fase2] JWT_LEGACY_BEARER_UNTIL inválida; Bearer legado segue aceito até corrigir a env.');
    }
    return true;
  }
  return now.getTime() <= cutoffMs;
}

function registrarUsoBearerLegado(): void {
  legacyBearerUses += 1;
  const nowMs = Date.now();
  if (nowMs - legacyBearerLastLogMs >= 60_000) {
    legacyBearerLastLogMs = nowMs;
    const until = process.env.JWT_LEGACY_BEARER_UNTIL?.trim() || 'sem data de corte';
    console.warn(`[jwt-fase2] Bearer legado usado (total no processo: ${legacyBearerUses}; corte: ${until}).`);
  }
}

export function extrairToken(req: Request): string | null {
  const fromCookie = req.cookies?.[COOKIE_NAME] || req.cookies?.auth_token;
  if (fromCookie) return fromCookie;
  const authHeader = req.headers['authorization'];
  if (authHeader?.startsWith('Bearer ')) {
    if (!legacyBearerAllowed()) return null;
    registrarUsoBearerLegado();
    return authHeader.slice(7);
  }
  return null;
}

export interface AuthRequest extends Request {
  user?: { id: string; nome_funcionario: string; empresa_id: string; role?: string; platform_admin?: boolean; scope?: string };
}

export async function autenticarToken(req: AuthRequest, res: Response, next: NextFunction) {
  const token = extrairToken(req);
  if (!token) {
    return res.status(401).json({
      error: 'Faça login com e-mail e senha para acessar o painel.',
      code: 'AUTH_REQUIRED',
    });
  }
  try {
    const payload = verifyAccessToken(token);
    if (payload.scope === 'billing') {
      return res.status(403).json({
        error: 'Sessão restrita à renovação. Conclua o pagamento para recuperar o acesso.',
        code: 'BILLING_ONLY',
      });
    }

    // O JWT é necessário, mas não é suficiente: o estado atual da empresa
    // continua sendo a fonte de verdade. Cancelamento no fim do período
    // permanece ativo enquanto expira_em estiver no futuro.
    if (!isAdminPayload(payload)) {
      const db = getDb();
      const empresa = await db.get(
        'SELECT status, expira_em FROM empresas WHERE id = ?',
        [payload.empresa_id]
      );
      if (!empresa || !empresaTemAcesso(empresa)) {
        return res.status(401).json({
          error: 'Sua assinatura não está ativa. Faça uma nova contratação para continuar.',
          code: 'SUBSCRIPTION_INACTIVE',
        });
      }
    }

    req.user = {
      id: payload.id,
      nome_funcionario: payload.nome_funcionario,
      empresa_id: payload.empresa_id,
      role: payload.role,
      platform_admin: payload.platform_admin === true,
    };
    return next();
  } catch {
    return res.status(401).json({
      error: 'Sessão expirada. Faça login novamente.',
      code: 'TOKEN_EXPIRED',
    });
  }
}

export function isPlatformAdminPrincipal(principal?: { empresa_id?: string; platform_admin?: boolean; email?: string; role?: string; scope?: string }): boolean {
  if (principal?.scope === 'billing') return false;
  // Email and legacy role are identifiers/display data, not authorization.
  // Platform privilege requires the reserved admin tenant or a signed claim
  // issued only by the verified administrative login/MFA flows.
  return principal?.empresa_id === 'admin' || principal?.platform_admin === true;
}

function isAdminPayload(payload?: { empresa_id?: string; role?: string; platform_admin?: boolean; scope?: string }): boolean {
  // Legacy role is display data, never proof of platform privilege.
  return isPlatformAdminPrincipal(payload);
}


/** Valida vínculo quando um endpoint público recebe empresa_id explicitamente. */
export function empresaInformadaPertenceAoToken(req: Request, empresaId: string): boolean {
  const token = extrairToken(req);
  if (!token) return false;
  try {
    const payload = verifyAccessToken(token);
    // Token billing vale aqui (checkout da própria empresa); nunca admin.
    return isPlatformAdminPrincipal(payload) || String(payload.empresa_id || '') === String(empresaId);
  } catch {
    return false;
  }
}

export function isAdminUser(user?: { empresa_id?: string; role?: string; platform_admin?: boolean; email?: string; scope?: string }): boolean {
  return isPlatformAdminPrincipal(user);
}

