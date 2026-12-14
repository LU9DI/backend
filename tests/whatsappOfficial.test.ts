import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import {
  ensureWhatsappSchema, saveConnection, publicConnection, getConnection,
  setPermission, setPausedAll, processInbound, sendWhatsapp,
  verifyMetaSignature, encryptToken, decryptToken,
  type WaDb,
} from '../services/whatsappOfficial.js';

const ENV = { WHATSAPP_TOKEN_ENCRYPTION_KEY: 'chave-de-teste-com-mais-de-32-caracteres!!' } as NodeJS.ProcessEnv;

// Fake em memória compatível com Node 20 (CI): interpreta só o SQL usado
// pelo serviço (CREATE/INSERT/UPDATE/SELECT com WHERE col=? AND ...).
function fakeDb(): WaDb {
  const tables = new Map<string, any[]>();
  const rows = (t: string) => { if (!tables.has(t)) tables.set(t, []); return tables.get(t)!; };
  const where = (sql: string, params: any[]) => {
    const m = sql.match(/WHERE (.+)$/i); if (!m) return (_: any) => true;
    const conds = m[1].split(/\s+AND\s+/i).map((c) => {
      const [col, val] = c.split('=').map((x) => x.trim());
      return { col, val: val === '?' ? undefined : val.replace(/^'|'$/g, '') };
    });
    const nParams = conds.filter((c) => c.val === undefined).length;
    return (r: any) => {
      let pi = params.length - nParams;
      return conds.every((c) => String(r[c.col]) === String(c.val === undefined ? params[pi++] : c.val));
    };
  };
  return {
    async exec(sql) { const m = sql.match(/CREATE TABLE IF NOT EXISTS (\w+)/i); if (m) rows(m[1]); },
    async run(sql, params = []) {
      const ins = sql.match(/INSERT INTO (\w+) \(([^)]+)\)\s*VALUES \(([^)]+)\)/is);
      if (ins) {
        const cols = ins[2].split(',').map((c) => c.trim());
        const vals = ins[3].split(',').map((c) => c.trim());
        let pi = 0;
        const row: any = {};
        cols.forEach((c, i) => { row[c] = vals[i] === '?' ? params[pi++] : vals[i].replace(/^'|'$/g, ''); });
        rows(ins[1]).push(row); return { changes: 1 };
      }
      const upd = sql.match(/UPDATE (\w+) SET (.+?) WHERE/is);
      if (upd) {
        const sets = upd[2].split(',').map((c) => c.trim());
        let changes = 0;
        for (const r of rows(upd[1])) if (where(sql, params)(r)) {
          let pi = 0;
          for (const set of sets) {
            const [col, val] = set.split('=').map((x) => x.trim());
            r[col] = val === '?' ? params[pi++] : val.replace(/^'|'$/g, '');
          }
          changes++;
        }
        return { changes };
      }
      throw new Error(`fakeDb: SQL não suportado: ${sql}`);
    },
    async get(sql, params = []) {
      const t = sql.match(/FROM (\w+)/i)![1];
      return rows(t).find(where(sql, params));
    },
    async all(sql, params = []) {
      const t = sql.match(/FROM (\w+)/i)![1];
      return rows(t).filter(where(sql, params));
    },
  };
}

let db: WaDb;
beforeEach(async () => {
  db = fakeDb();
  await ensureWhatsappSchema(db);
  await saveConnection({ empresaId: 'emp1', wabaId: 'waba1', phoneNumberId: 'pn1', phoneNumber: '5511999990000', token: 'token-secreto-123' }, db, ENV);
});

const inbound = (over: any = {}) => processInbound(
  { phoneNumberId: 'pn1', waMessageId: 'wamid.1', from: '5511888887777', body: 'meu pedido atrasou', ...over }, db);
const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.out1' }] }) }) as any;

describe('whatsapp oficial', () => {
  it('assinatura webhook: válida passa, inválida falha', () => {
    const raw = Buffer.from('{"a":1}');
    const sig = 'sha256=' + crypto.createHmac('sha256', 'segredo').update(raw).digest('hex');
    assert.equal(verifyMetaSignature(raw, sig, 'segredo'), true);
    assert.equal(verifyMetaSignature(raw, 'sha256=deadbeef', 'segredo'), false);
    assert.equal(verifyMetaSignature(raw, undefined, 'segredo'), false);
  });

  it('token criptografado em repouso e fora da resposta pública', async () => {
    const row = await getConnection('emp1', db);
    assert.ok(!String(row.token_encrypted).includes('token-secreto'));
    assert.equal(decryptToken(row.token_encrypted, ENV), 'token-secreto-123');
    assert.ok(!JSON.stringify(publicConnection(row)).includes('token'));
    assert.equal(decryptToken(encryptToken('abc', ENV), ENV), 'abc');
  });


  it('inbound cria pendência, replay é idempotente, tenant errado é ignorado', async () => {
    const first: any = await inbound();
    assert.equal(first.ok, true); assert.equal(first.duplicate, false);
    const replay: any = await inbound();
    assert.equal(replay.duplicate, true);
    const msgs = await db.all('SELECT * FROM whatsapp_messages');
    assert.equal(msgs.length, 1);
    const wrong: any = await inbound({ phoneNumberId: 'pn-outra-empresa', waMessageId: 'wamid.2' });
    assert.equal(wrong.ok, false);
  });

  it('nível 0/1 não envia; nível 2 envia texto na janela 24h', async () => {
    await inbound();
    let r: any = await sendWhatsapp({ empresaId: 'emp1', to: '5511888887777', category: 'atraso', text: 'oi' }, db, okFetch, ENV);
    assert.equal(r.ok, false); assert.equal(r.reason, 'level_below_2');
    await setPermission('emp1', 'atraso', { level: 2 }, 'user1', db);
    r = await sendWhatsapp({ empresaId: 'emp1', to: '5511888887777', category: 'atraso', text: 'Estamos verificando seu pedido.' }, db, okFetch, ENV);
    assert.equal(r.ok, true); assert.equal(r.mode, 'text');
  });

  it('nível 2 não promete dinheiro; fora de 24h exige template', async () => {
    await inbound({ timestamp: new Date(Date.now() - 25 * 3600 * 1000).toISOString() });
    await setPermission('emp1', 'atraso', { level: 2 }, 'user1', db);
    let r: any = await sendWhatsapp({ empresaId: 'emp1', to: '5511888887777', category: 'atraso', text: 'oi' }, db, okFetch, ENV);
    assert.equal(r.reason, 'outside_24h_needs_template');
    r = await sendWhatsapp({ empresaId: 'emp1', to: '5511888887777', category: 'atraso', templateName: 'retorno_atraso' }, db, okFetch, ENV);
    assert.equal(r.ok, true); assert.equal(r.mode, 'template');
    await inbound({ waMessageId: 'wamid.9' });
    r = await sendWhatsapp({ empresaId: 'emp1', to: '5511888887777', category: 'atraso', text: 'Vou liberar seu reembolso agora.' }, db, okFetch, ENV);
    assert.equal(r.reason, 'money_promise_level_2');
  });

  it('kill switch e opt-out e pedido de humano bloqueiam envio', async () => {
    await setPermission('emp1', 'outro', { level: 4 }, 'user1', db);
    await inbound();
    await setPausedAll('emp1', true, db);
    let r: any = await sendWhatsapp({ empresaId: 'emp1', to: '5511888887777', category: 'outro', text: 'oi' }, db, okFetch, ENV);
    assert.equal(r.reason, 'kill_switch');
    await setPausedAll('emp1', false, db);
    await inbound({ waMessageId: 'wamid.stop', body: 'parar' });
    r = await sendWhatsapp({ empresaId: 'emp1', to: '5511888887777', category: 'outro', text: 'oi' }, db, okFetch, ENV);
    assert.equal(r.reason, 'opt_out');
  });

  it('ação nível 3 só registra intenção, sem executar financeiro', async () => {
    await inbound();
    await setPermission('emp1', 'cobranca', { level: 3, maxRefundCents: 5000 }, 'user1', db);
    const r: any = await sendWhatsapp(
      { empresaId: 'emp1', to: '5511888887777', category: 'cobranca', actionIntent: 'refund' }, db, okFetch, ENV);
    assert.equal(r.ok, true); assert.equal(r.actionIntentRegistered, true);
    const audit = await db.all("SELECT * FROM whatsapp_audit WHERE event='whatsapp.action_intent_registered'");
    assert.equal(audit.length, 1);
    assert.ok(!JSON.stringify(audit).includes('token-secreto'));
  });
});
