import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  ensureWhatsappSchema, saveConnection, setPermission, listPendencias,
  getWhatsappUsage, type WaDb,
} from '../services/whatsappOfficial.js';
import {
  processInboundWithDot, decideDraft, listDrafts, listActions,
  classifyDeterministic, detectAction,
} from '../services/whatsappDotEngine.js';

const ENV = { WHATSAPP_TOKEN_ENCRYPTION_KEY: 'chave-de-teste-com-mais-de-32-caracteres!!',
  META_WA_REVIEW_TEMPLATE: 'convite_avaliacao' } as NodeJS.ProcessEnv;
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



let db: WaDb; let sent: any[];
const okFetch = async (_url: string, init: any) => {
  sent.push(JSON.parse(init.body));
  return { ok: true, status: 200, json: async () => ({ messages: [{ id: `wamid.out${sent.length}` }] }) } as any;
};
const fakeAi = async (system: string, _user: string) => system.includes('Classifique')
  ? { text: '{"category":"duvida","confidence":0.9}', tokens: 10 }
  : { text: 'Obrigado pela mensagem. Já registrei e estamos cuidando disso.', tokens: 20 };
const deps = () => ({ db, fetchImpl: okFetch as any, env: ENV, ai: fakeAi, plan: 'pro' });
const inbound = (body: string, id = 'wamid.1') =>
  processInboundWithDot({ phoneNumberId: 'pn1', waMessageId: id, from: '5511888887777', body }, deps());

beforeEach(async () => {
  db = fakeDb(); sent = [];
  await ensureWhatsappSchema(db);
  await saveConnection({ empresaId: 'emp1', wabaId: 'waba1', phoneNumberId: 'pn1',
    phoneNumber: '5511999990000', token: 'token-secreto-123' }, db, ENV);
});

describe('motor Dot WhatsApp níveis 0-4', () => {
  it('classificação e detecção de ação determinísticas', () => {
    assert.equal(classifyDeterministic('meu pedido atrasou').category, 'atraso');
    assert.equal(classifyDeterministic('quero cancelar').category, 'cancelamento');
    assert.deepEqual(detectAction('quero desconto de 10%'), { type: 'desconto', pct: 10 });
    assert.deepEqual(detectAction('reembolso de R$ 50,00'), { type: 'reembolso', cents: 5000 });
  });

  it('nível 0 classifica e resume, não envia', async () => {
    await setPermission('emp1', 'atraso', { level: 0 }, 'user1', db);
    const r: any = await inbound('meu pedido atrasou muito');
    assert.equal(r.engine, 'observado'); assert.equal(r.category, 'atraso');
    assert.equal(sent.length, 0);
    const p = (await listPendencias('emp1', {}, db)).pendencias[0] as any;
    assert.equal(p.category, 'atraso'); assert.ok(p.summary.includes('atraso'));
  });

  it('nível 1 cria rascunho; aprovar envia, rejeitar descarta', async () => {
    await setPermission('emp1', 'atraso', { level: 1 }, 'user1', db);
    const r: any = await inbound('meu pedido atrasou');
    assert.equal(r.engine, 'rascunho_criado'); assert.equal(sent.length, 0);
    const drafts = await listDrafts('emp1', db);
    assert.equal(drafts.length, 1); assert.equal(drafts[0].status, 'pendente_aprovacao');
    const ok: any = await decideDraft('emp1', r.draftId, true, 'user1', deps());
    assert.equal(ok.status, 'aprovado_e_enviado'); assert.equal(sent.length, 1);
    const again: any = await decideDraft('emp1', r.draftId, false, 'user1', deps());
    assert.equal(again.ok, false);
  });

  it('nível 2 gera e envia resposta sozinho', async () => {
    await setPermission('emp1', 'atraso', { level: 2 }, 'user1', db);
    const r: any = await inbound('meu pedido atrasou');
    assert.equal(r.engine, 'respondido'); assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'text');
  });

  it('nível 3 executa desconto dentro do teto e escala acima dele', async () => {
    await setPermission('emp1', 'cobranca', { level: 3, maxDiscountPct: 15, maxRefundCents: 10000 }, 'user1', db);
    const r: any = await inbound('quero desconto de 10% na cobrança');
    assert.equal(r.engine, 'acao_executada'); assert.equal(r.action, 'desconto');
    assert.equal(sent.length, 1);
    let actions = await listActions('emp1', db);
    assert.equal(actions[0].status, 'executada'); assert.equal(Number(actions[0].value_pct), 10);
    const r2: any = await inbound('quero desconto de 50% na cobrança', 'wamid.2');
    assert.equal(r2.engine, 'escalado'); assert.equal(r2.reason, 'acima_do_teto');
    actions = await listActions('emp1', db);
    assert.equal(actions[0].status, 'escalada');
  });

  it('nível 3 reagendar registra ação com estado', async () => {
    await setPermission('emp1', 'duvida', { level: 3 }, 'user1', db);
    const r: any = await inbound('preciso reagendar meu horário, qual o próximo?');
    assert.equal(r.engine, 'acao_executada'); assert.equal(r.action, 'reagendar');
    assert.equal((await listActions('emp1', db))[0].status, 'executada');
  });

  it('nível 4 resolve, fecha e convida Google contando proativa', async () => {
    await setPermission('emp1', 'cobranca', { level: 4, maxRefundCents: 10000 }, 'user1', db);
    const r: any = await inbound('quero reembolso de R$ 50,00 da cobrança');
    assert.equal(r.engine, 'resolvido_e_convidado'); assert.equal(r.inviteOk, true);
    assert.equal(sent.length, 2); assert.equal(sent[1].type, 'template');
    const p = (await listPendencias('emp1', {}, db)).pendencias[0];
    assert.equal(p.status, 'resolvida');
    const usage = await getWhatsappUsage('emp1', 'pro', db, ENV);
    assert.equal(usage.proactive_sent, 1); assert.equal(usage.messages_sent, 2);
    assert.equal((await listActions('emp1', db))[0].status, 'executada');
  });

  it('parar e pedido de humano vencem qualquer nível', async () => {
    await setPermission('emp1', 'atraso', { level: 4 }, 'user1', db);
    const r: any = await inbound('meu pedido atrasou, quero falar com humano');
    assert.equal(r.engine, 'parado_pelo_cliente'); assert.equal(sent.length, 0);
  });
});
