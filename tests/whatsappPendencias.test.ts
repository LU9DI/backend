import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  ensureWhatsappSchema, saveConnection, setPermission, processInbound, sendWhatsapp,
  listPendencias, getPendenciaDetail, getWhatsappMetrics, getWhatsappUsage,
  getCachedResponse, putCachedResponse, recordTokenUsage, tokenBudgetState,
  whatsappPlanLimits, abrirPendenciaAvaliacao, type WaDb,
} from '../services/whatsappOfficial.js';
import { dotPlanAllowed } from '../services/dotAccessGate.js';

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
  await processInbound({ phoneNumberId: 'pn1', waMessageId: 'wamid.1', from: '5511888887777', body: 'meu pedido atrasou' }, db);
});
const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.out1' }] }) }) as any;

describe('pendências fase 0 + cotas', () => {
  it('trial acessa WhatsApp/pendências, Dot geral segue Rei/Corporativo', () => {
    assert.equal(dotPlanAllowed('trial', true), true);
    assert.equal(dotPlanAllowed('pro', true), true);
    assert.equal(dotPlanAllowed('trial'), false);
    assert.equal(whatsappPlanLimits('trial', ENV).messages_limit, 200);
    assert.equal(whatsappPlanLimits('trial', { ...ENV, WA_QUOTA_TRIAL_MESSAGES: '7' } as any).messages_limit, 7);
  });

  it('lista/detalhe/métricas com isolamento de tenant', async () => {
    const list = await listPendencias('emp1', {}, db);
    assert.equal(list.total, 1);
    const id = list.pendencias[0].id;
    const detail = await getPendenciaDetail('emp1', id, db);
    assert.equal(detail?.messages.length, 1);
    assert.ok(!JSON.stringify(detail).includes('token-secreto'));
    assert.equal(await getPendenciaDetail('outra-empresa', id, db), null);
    assert.equal((await listPendencias('outra-empresa', {}, db)).total, 0);
    const metrics = await getWhatsappMetrics('emp1', 'trial', db, ENV);
    assert.equal(metrics.abertas, 1);
    assert.equal(metrics.usage.messages_limit, 200);
  });

  it('cota estourada bloqueia envio, escala e audita; sucesso conta', async () => {
    await setPermission('emp1', 'atraso', { level: 2 }, 'user1', db);
    const env = { ...ENV, WA_QUOTA_TRIAL_MESSAGES: '1' } as NodeJS.ProcessEnv;
    let r: any = await sendWhatsapp({ empresaId: 'emp1', to: '5511888887777', category: 'atraso', text: 'Estamos verificando.', plan: 'trial' }, db, okFetch, env);
    assert.equal(r.ok, true);
    assert.equal((await getWhatsappUsage('emp1', 'trial', db, env)).messages_sent, 1);
    r = await sendWhatsapp({ empresaId: 'emp1', to: '5511888887777', category: 'atraso', text: 'Outra resposta.', plan: 'trial' }, db, okFetch, env);
    assert.equal(r.ok, false); assert.equal(r.reason, 'quota_exceeded'); assert.equal(r.escalated, true);
    const audit = await db.all("SELECT * FROM whatsapp_audit WHERE event='whatsapp.quota_exceeded'");
    assert.equal(audit.length, 1);
    const list = await listPendencias('emp1', { status: 'escalada' }, db);
    assert.equal(list.total, 1);
  });

  it('cache hit por texto normalizado e expiração', async () => {
    await putCachedResponse('emp1', 'atraso', 'Meu pedido atrasou!', 'Estamos verificando.', 'trial', db, ENV);
    assert.equal(await getCachedResponse('emp1', 'atraso', 'meu pedido atrasou!', db), 'Estamos verificando.');
    assert.equal(await getCachedResponse('outra', 'atraso', 'meu pedido atrasou!', db), null);
    await db.run('UPDATE whatsapp_response_cache SET expires_at=? WHERE empresa_id=?', ['2000-01-01T00:00:00.000Z', 'emp1']);
    assert.equal(await getCachedResponse('emp1', 'atraso', 'meu pedido atrasou!', db), null);
  });

  it('orçamento de tokens degrada: ok, summarize, escalate', async () => {
    const list = await listPendencias('emp1', {}, db);
    const id = list.pendencias[0].id;
    assert.equal((await tokenBudgetState('emp1', id, 'trial', db, ENV)).action, 'ok');
    await recordTokenUsage('emp1', id, 1700, db);
    assert.equal((await tokenBudgetState('emp1', id, 'trial', db, ENV)).action, 'summarize');
    await recordTokenUsage('emp1', id, 400, db);
    const state = await tokenBudgetState('emp1', id, 'trial', db, ENV);
    assert.equal(state.action, 'escalate'); assert.equal(state.remaining, 0);
  });

  it('tokens estourados não bloqueiam envio: escala, audita e cacheia resposta', async () => {
    await setPermission('emp1', 'atraso', { level: 2 }, 'user1', db);
    const id = (await listPendencias('emp1', {}, db)).pendencias[0].id;
    await recordTokenUsage('emp1', id, 99999, db);
    const r: any = await sendWhatsapp({ empresaId: 'emp1', to: '5511888887777',
      category: 'atraso', text: 'Estamos verificando seu pedido.', plan: 'trial' }, db, okFetch, ENV);
    assert.equal(r.ok, true);
    assert.equal(r.token_budget.action, 'escalate');
    assert.equal((await listPendencias('emp1', { status: 'escalada' }, db)).total, 1);
    assert.equal((await db.all(
      "SELECT * FROM whatsapp_audit WHERE event='whatsapp.token_budget_escalate'")).length, 1);
    assert.equal(await getCachedResponse('emp1', 'atraso', 'meu pedido atrasou', db),
      'Estamos verificando seu pedido.');
  });

  it('teto proativo separado: template conta nos dois, bloqueio não afeta janela', async () => {
    await setPermission('emp1', 'atraso', { level: 2 }, 'user1', db);
    const env = { ...ENV, WA_QUOTA_TRIAL_PROACTIVE: '1' } as NodeJS.ProcessEnv;
    let r: any = await sendWhatsapp({ empresaId: 'emp1', to: '5511888887777', category: 'atraso',
      templateName: 'atualizacao_pedido', plan: 'trial' }, db, okFetch, env);
    assert.equal(r.ok, true); assert.equal(r.mode, 'template');
    let usage = await getWhatsappUsage('emp1', 'trial', db, env);
    assert.equal(usage.messages_sent, 1); assert.equal(usage.proactive_sent, 1);
    assert.equal(usage.proactive_limit, 1); assert.equal(usage.proactive_remaining, 0);
    r = await sendWhatsapp({ empresaId: 'emp1', to: '5511888887777', category: 'atraso',
      templateName: 'atualizacao_pedido', plan: 'trial' }, db, okFetch, env);
    assert.equal(r.ok, false); assert.equal(r.reason, 'proactive_quota_exceeded');
    assert.equal(r.escalated, true);
    assert.equal((await db.all(
      "SELECT * FROM whatsapp_audit WHERE event='whatsapp.proactive_quota_exceeded'")).length, 1);
    // Resposta dentro da janela de 24h continua normal.
    r = await sendWhatsapp({ empresaId: 'emp1', to: '5511888887777', category: 'atraso',
      text: 'Estamos verificando.', plan: 'trial' }, db, okFetch, env);
    assert.equal(r.ok, true); assert.equal(r.mode, 'text');
    usage = await getWhatsappUsage('emp1', 'trial', db, env);
    assert.equal(usage.messages_sent, 2); assert.equal(usage.proactive_sent, 1);
    const metrics = await getWhatsappMetrics('emp1', 'trial', db, env);
    assert.equal(metrics.usage.proactive_sent, 1);
  });

  it('defaults proativos por plano e env', () => {
    const expected: Record<string, number> = { trial: 10, inicial: 25, pro: 50,
      ultra: 100, corporativo: 200, rei: 450, enterprise: 450 };
    for (const [plan, limit] of Object.entries(expected)) {
      assert.equal(whatsappPlanLimits(plan, ENV).proactive_limit, limit, plan);
    }
    assert.equal(whatsappPlanLimits('pro', { ...ENV, WA_QUOTA_PRO_PROACTIVE: '9' } as any).proactive_limit, 9);
    assert.equal(whatsappPlanLimits('enterprise', { ...ENV, WA_QUOTA_ENTERPRISE_PROACTIVE: '9' } as any).proactive_limit, 9);
  });

  it('avaliação 0-3 abre pendência na fila do Dot', async () => {
    const db = fakeDb();
    const r = await abrirPendenciaAvaliacao({ empresaId:'emp1', customerPhone:'5511999998888', rating:2, comment:'Atrasou', reviewId:7 }, db);
    assert.ok(r.pendenciaId);
    const list = await listPendencias('emp1', {}, db);
    assert.equal(list.total, 1);
    assert.equal(list.pendencias[0].customer_phone, '5511999998888');
    assert.equal(list.pendencias[0].status, 'triada');
    // Segunda avaliação do mesmo cliente reusa a pendência.
    const r2 = await abrirPendenciaAvaliacao({ empresaId:'emp1', customerPhone:'5511999998888', rating:1, reviewId:8 }, db);
    assert.equal(r2.pendenciaId, r.pendenciaId);
    assert.equal((await listPendencias('emp1', {}, db)).total, 1);
  });
});
