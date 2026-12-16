import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { extrairToken, legacyBearerAllowed, legacyBearerUseCount } from '../lib/auth.js';

const req = (cookies: any, authorization?: string) =>
  ({ cookies, headers: authorization ? { authorization } : {} }) as any;

afterEach(() => {
  delete process.env.JWT_LEGACY_BEARER_UNTIL;
  delete process.env.JWT_LEGACY_BEARER_DISABLED;
});

test('JWT fase 2: sem env, Bearer legado segue aceito e é contado', () => {
  const antes = legacyBearerUseCount();
  assert.equal(extrairToken(req({}, 'Bearer tok-legado')), 'tok-legado');
  assert.equal(legacyBearerUseCount(), antes + 1);
  // Cookie tem prioridade e não conta como legado.
  assert.equal(extrairToken(req({ saas_auth_token: 'cookie-tok' }, 'Bearer tok-legado')), 'cookie-tok');
  assert.equal(legacyBearerUseCount(), antes + 1);
});

test('JWT fase 2: após JWT_LEGACY_BEARER_UNTIL, Bearer sem cookie é recusado', () => {
  process.env.JWT_LEGACY_BEARER_UNTIL = '2000-01-01T00:00:00Z';
  assert.equal(legacyBearerAllowed(), false);
  assert.equal(extrairToken(req({}, 'Bearer tok-legado')), null);
  // Cookie continua válido após o corte.
  assert.equal(extrairToken(req({ auth_token: 'cookie-tok' }, 'Bearer tok-legado')), 'cookie-tok');
});

test('JWT fase 2: corte futuro mantém Bearer; DISABLED recusa de imediato', () => {
  process.env.JWT_LEGACY_BEARER_UNTIL = '2999-01-01T00:00:00Z';
  assert.equal(extrairToken(req({}, 'Bearer tok-legado')), 'tok-legado');
  process.env.JWT_LEGACY_BEARER_DISABLED = 'true';
  assert.equal(extrairToken(req({}, 'Bearer tok-legado')), null);
});

test('JWT fase 2: data de corte inválida não quebra clientes', () => {
  process.env.JWT_LEGACY_BEARER_UNTIL = 'não-é-data';
  assert.equal(legacyBearerAllowed(), true);
  assert.equal(extrairToken(req({}, 'Bearer tok-legado')), 'tok-legado');
});
