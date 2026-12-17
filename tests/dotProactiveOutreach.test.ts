import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  scheduleProactiveOutreach, processDueProactiveOutreach, buildProactiveCopy,
} from '../services/dotProactiveOutreach.js';
import { abrirPendenciaAvaliacao, type WaDb } from '../services/whatsappOfficial.js';
import { reviewOutcome, WHATSAPP_AVISO } from '../services/reviewService.js';
import { validateBody, schemaReview } from '../middleware/validate.js';

function fakeDb(): WaDb & { tables: Map<string, any[]> } {
  const tables = new Map<string, any[]>();
  const rows = (t: string) => { if (!tables.has(t)) tables.set(t, []); return tables.get(t)!; };
  const match = (sql: string, params: any[]) => (r: any) => {
    const m = sql.match(/WHERE (.+)$/is); if (!m) return true;
    const where = m[1].replace(/\s+(ORDER\s+BY|LIMIT|GROUP\s+BY)\b.*$/is, '');
    let pi = 0;
    return where.split(/\s+AND\s+/i).every((c) => {
      const mm = c.trim().match(/^(\w+)\s*(<=|>=|<|>|=)\s*(\?|'[^']*'|-?\d+(?:\.\d+)?)$/);
      if (!mm) return true;
      const v = mm[3] === '?' ? params[pi++] : mm[3].replace(/^'|'$/g, '');
      if (r[mm[1]] === null || r[mm[1]] === undefined) return false;
      if (mm[2] === '<=') return String(r[mm[1]]) <= String(v);
      if (mm[2] === '>=') return String(r[mm[1]]) >= String(v);
      if (mm[2] === '<') return String(r[mm[1]]) < String(v);
      if (mm[2] === '>') return String(r[mm[1]]) > String(v);
      return String(r[mm[1]]) === String(v);
    });
  };
  return {
    tables,
    async exec(sql) { const m = sql.match(/CREATE TABLE IF NOT EXISTS (\w+)/i); if (m) rows(m[1]); },
    async run(sql, params = []) {
      const ins = sql.match(/INSERT(?:\s+OR\s+\w+)?\s+INTO\s+(\w+)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)/is);
      if (ins) {
        const cols = ins[2].split(',').map((c) => c.trim());
        const vals = ins[3].split(',').map((c) => c.trim());
        let pi = 0; const row: any = {};
        cols.forEach((c, i) => { row[c] = vals[i] === '?' ? params[pi++] : vals[i] === 'NULL' ? null : vals[i].replace(/^'|'$/g, ''); });
        rows(ins[1]).push(row); return { changes: 1 };
      }
      const upd = sql.match(/UPDATE (\w+) SET (.+?) WHERE/is);
      if (upd) {
        let changes = 0;
        for (const r of rows(upd[1])) if (match(sql, params.slice((upd[2].match(/\?/g) || []).length))(r)) {
          let pi = 0;
          for (const set of upd[2].split(',').map((c) => c.trim())) {
            const [col, val] = set.split('=').map((x) => x.trim());
            r[col] = val === '?' ? params[pi++] : val.replace(/^'|'$/g, '');
          }
          changes++;
        }
        return { changes };
      }
      throw new Error(`fakeDb: SQL não suportado: ${sql}`);
    },
    async get(sql, params = []) { const t = sql.match(/FROM (\w+)/i)![1]; return rows(t).find(match(sql, params)); },
    async all(sql, params = []) { const t = sql.match(/FROM (\w+)/i)![1]; return rows(t).filter(match(sql, params)); },
  };
}

const ENV_ON = { FILTRA_DOT_PROACTIVE_ENABLED: '1', WHATSAPP_PROACTIVE_TEMPLATE: 'filtra_retorno_utility' } as NodeJS.ProcessEnv;
const T0 = Date.parse('2026-12-15T15:00:00.000Z'); // 12h Sao Paulo
let db: ReturnType<typeof fakeDb>;
let sends: any[];
const sendOk = async (input: any) => { sends.push(input); return { ok: true, waMessageId: 'wamid.out', mode: 'template', level: 2 }; };

beforeEach(() => {
  db = fakeDb(); sends = [];
  // Consentimento explicito gravado na review (checkbox do formulario).
  db.tables.set('reviews', [{ id: 42, proactive_consent: 1, treated_at: null }]);
});

const schedule = (over: any = {}, env: any = ENV_ON) => scheduleProactiveOutreach({
  reviewId: 42, empresaId: 'emp1', customerPhone: '5511888887777', rating: 2,
  reviewCreatedAt: new Date(T0).toISOString(), consent: true, ...over,
}, db, env);

describe('dot proactive outreach 24h', () => {
  it('gate desligado por padrão não agenda', async () => {
    const r = await schedule({}, {} as NodeJS.ProcessEnv);
    assert.equal(r.ok, false);
    assert.equal((db.tables.get('whatsapp_proactive_outreach') || []).length, 0);
  });

  it('sem consentimento não agenda; nota alta não agenda', async () => {
    assert.equal((await schedule({ consent: false })).ok, false);
    assert.equal((await schedule({ rating: 5 })).ok, false);
  });

  it('não dispara antes de 24h', async () => {
    await schedule();
    const res = await processDueProactiveOutreach(T0 + 23 * 3600e3, db, ENV_ON, sendOk as any);
    assert.equal(res.length, 0);
    assert.equal(sends.length, 0);
  });

  it('dispara uma única vez após 24h sem contato', async () => {
    await schedule();
    const r1 = await processDueProactiveOutreach(T0 + 25 * 3600e3, db, ENV_ON, sendOk as any);
    assert.equal(r1[0].status, 'sent');
    assert.equal(sends.length, 1);
    assert.equal(sends[0].templateName, 'filtra_retorno_utility');
    const r2 = await processDueProactiveOutreach(T0 + 26 * 3600e3, db, ENV_ON, sendOk as any);
    assert.equal(r2.length, 0);
    assert.equal(sends.length, 1);
  });

  it('cliente contatou antes: não dispara', async () => {
    await schedule();
    db.tables.set('whatsapp_pendencias', [{
      id: 'p1', empresa_id: 'emp1', customer_phone: '5511888887777',
      last_inbound_at: new Date(T0 + 3600e3).toISOString(), opt_out: 0, human_requested: 0,
    }]);
    const res = await processDueProactiveOutreach(T0 + 25 * 3600e3, db, ENV_ON, sendOk as any);
    assert.equal(res[0].status, 'replied');
    assert.equal(sends.length, 0);
  });

  it('opt-out não dispara', async () => {
    await schedule();
    db.tables.set('whatsapp_pendencias', [{
      id: 'p1', empresa_id: 'emp1', customer_phone: '5511888887777',
      last_inbound_at: null, opt_out: 1, human_requested: 0,
    }]);
    const res = await processDueProactiveOutreach(T0 + 25 * 3600e3, db, ENV_ON, sendOk as any);
    assert.equal(res[0].status, 'cancelled');
    assert.equal(sends.length, 0);
  });

  it('sem consentimento gravado na review não dispara', async () => {
    await schedule();
    db.tables.set('reviews', [{ id: 42, proactive_consent: 0, treated_at: null }]);
    const res = await processDueProactiveOutreach(T0 + 25 * 3600e3, db, ENV_ON, sendOk as any);
    assert.equal(res[0].status, 'cancelled');
    assert.equal(res[0].reason, 'no_explicit_consent');
    assert.equal(sends.length, 0);
  });

  it('template ausente falha fechado (escalated, sem envio)', async () => {
    await schedule();
    const env = { FILTRA_DOT_PROACTIVE_ENABLED: '1' } as NodeJS.ProcessEnv;
    const res = await processDueProactiveOutreach(T0 + 25 * 3600e3, db, env, sendOk as any);
    assert.equal(res[0].status, 'escalated');
    assert.equal(res[0].reason, 'template_not_configured');
    assert.equal(sends.length, 0);
  });

  it('agendamento idempotente por review', async () => {
    await schedule();
    const again = await schedule();
    assert.equal((again as any).duplicate, true);
    assert.equal(db.tables.get('whatsapp_proactive_outreach')!.length, 1);
  });

  it('copy natural, sem mencionar nota nem Google', () => {
    for (let seed = 0; seed < 3; seed++) {
      const copy = buildProactiveCopy({ nomeEmpresa: 'Loja X', nomeCliente: 'Ana', seed });
      assert.match(copy, /Loja X/);
      assert.doesNotMatch(copy, /nota|Google|avalia/i);
      assert.match(copy, /pessoa|equipe/);
    }
  });
});

describe('dot proactive: gates e cancelamentos (backend produção)', () => {
  it('gate desligado: processDue não cria tabela nem envia', async () => {
    const res = await processDueProactiveOutreach(T0 + 25 * 3600e3, db, {} as NodeJS.ProcessEnv, sendOk as any);
    assert.deepEqual(res, []);
    assert.equal(db.tables.has('whatsapp_proactive_outreach'), false);
    assert.equal(sends.length, 0);
  });

  it('pedido de humano escala sem enviar', async () => {
    await schedule();
    db.tables.set('whatsapp_pendencias', [{
      id: 'p1', empresa_id: 'emp1', customer_phone: '5511888887777',
      last_inbound_at: null, opt_out: 0, human_requested: 1,
    }]);
    const res = await processDueProactiveOutreach(T0 + 25 * 3600e3, db, ENV_ON, sendOk as any);
    assert.equal(res[0].status, 'escalated');
    assert.equal(res[0].reason, 'human_requested');
    assert.equal(sends.length, 0);
  });

  it('review tratada cancela como resolvido', async () => {
    await schedule();
    db.tables.set('reviews', [{ id: 42, proactive_consent: 1, treated_at: new Date(T0 + 3600e3).toISOString() }]);
    const res = await processDueProactiveOutreach(T0 + 25 * 3600e3, db, ENV_ON, sendOk as any);
    assert.equal(res[0].status, 'resolved');
    assert.equal(sends.length, 0);
  });

  it('envio bloqueado pelo sendWhatsapp escala (ex.: nível < 2)', async () => {
    await schedule();
    const blocked = async () => ({ ok: false, reason: 'level_below_2' });
    const res = await processDueProactiveOutreach(T0 + 25 * 3600e3, db, ENV_ON, blocked as any);
    assert.equal(res[0].status, 'escalated');
    assert.equal(res[0].reason, 'send_blocked:level_below_2');
  });

  it('linha já reivindicada (processing) não dispara de novo', async () => {
    await schedule();
    db.tables.get('whatsapp_proactive_outreach')![0].status = 'processing';
    const res = await processDueProactiveOutreach(T0 + 25 * 3600e3, db, ENV_ON, sendOk as any);
    assert.equal(res.length, 0);
    assert.equal(sends.length, 0);
  });

  it('contato inbound anterior à review não cancela', async () => {
    await schedule();
    db.tables.set('whatsapp_pendencias', [{
      id: 'p1', empresa_id: 'emp1', customer_phone: '5511888887777',
      last_inbound_at: new Date(T0 - 3600e3).toISOString(), opt_out: 0, human_requested: 0,
    }]);
    const res = await processDueProactiveOutreach(T0 + 25 * 3600e3, db, ENV_ON, sendOk as any);
    assert.equal(res[0].status, 'sent');
  });
});

describe('abrirPendenciaAvaliacao não finge inbound', () => {
  it('pendência nova: last_inbound_at NULL e mensagem system', async () => {
    const d = fakeDb();
    const r = await abrirPendenciaAvaliacao(
      { empresaId: 'emp1', customerPhone: '5511999998888', rating: 2, comment: 'Atrasou', reviewId: 7 }, d);
    const pend = d.tables.get('whatsapp_pendencias')![0];
    assert.equal(pend.id, r.pendenciaId);
    assert.equal(pend.last_inbound_at, null);
    const msg = d.tables.get('whatsapp_messages')![0];
    assert.equal(msg.direction, 'system');
  });

  it('pendência existente: preserva last_inbound_at, opt-out e humano', async () => {
    const d = fakeDb();
    const inbound = '2026-12-14T10:00:00.000Z';
    d.tables.set('whatsapp_pendencias', [{
      id: 'p9', empresa_id: 'emp1', customer_phone: '5511999998888', category: 'outro',
      status: 'escalada', last_inbound_at: inbound, opt_out: 1, human_requested: 1,
      created_at: inbound, updated_at: inbound,
    }]);
    await abrirPendenciaAvaliacao(
      { empresaId: 'emp1', customerPhone: '5511999998888', rating: 1, reviewId: 8 }, d);
    const pend = d.tables.get('whatsapp_pendencias')![0];
    assert.equal(pend.last_inbound_at, inbound);
    assert.equal(pend.opt_out, 1);
    assert.equal(pend.human_requested, 1);
    assert.equal(pend.status, 'escalada');
  });
});

describe('reviewOutcome: aviso WhatsApp só 1-3, Google sempre', () => {
  const GOOGLE = 'https://search.google.com/local/writereview?placeid=ChIJabc123456';
  it('1-3 aviso/link; 4-5 sem aviso, Google presente', () => {
    const outs = [1, 2, 3, 4, 5].map((r) => reviewOutcome(r, GOOGLE, '5511999998888', 'Loja X'));
    for (const o of outs) assert.equal(o.google_review_url, GOOGLE);
    for (const o of outs.slice(0, 3)) {
      assert.equal(o.whatsapp_aviso, WHATSAPP_AVISO);
      assert.ok(o.whatsapp_empresa_url);
      assert.doesNotMatch(o.whatsapp_mensagem!, /insatisfeito|nota|★/i);
    }
    for (const o of outs.slice(3)) {
      assert.equal(o.whatsapp_aviso, null);
      assert.equal(o.whatsapp_empresa_url, null);
      assert.equal(o.whatsapp_mensagem, null);
    }
    assert.deepEqual(outs.map((o) => o.recuperacao_whatsapp), [true, true, true, false, false]);
  });
  it('sem WhatsApp da empresa: aviso 1-3, link null; 4-5 sem aviso', () => {
    for (const r of [1, 2, 3]) {
      const o = reviewOutcome(r, GOOGLE, null, 'Loja X');
      assert.equal(o.whatsapp_aviso, WHATSAPP_AVISO);
      assert.equal(o.whatsapp_empresa_url, null);
    }
    for (const r of [4, 5]) assert.equal(reviewOutcome(r, GOOGLE, null, 'Loja X').whatsapp_aviso, null);
  });
});

describe('schemaReview: WhatsApp opcional, consentimento explícito', () => {
  const run = (body: any) => {
    let status = 0; let payload: any; let nexted = false;
    const req: any = { body };
    const res: any = { status(c: number) { status = c; return this; }, json(p: any) { payload = p; return this; } };
    validateBody(schemaReview)(req, res, () => { nexted = true; });
    return { status, payload, nexted, req };
  };
  it('nota baixa sem client_whatsapp passa (opcional)', () => {
    const r = run({ rating: 2, comment: 'demorou', empresa_id: 'emp1' });
    assert.equal(r.nexted, true, JSON.stringify(r.payload));
  });
  it('proactive_consent boolean é aceito e repassado', () => {
    const r = run({ rating: 2, comment: 'demorou', empresa_id: 'emp1', client_whatsapp: '11988887777', proactive_consent: true });
    assert.equal(r.nexted, true, JSON.stringify(r.payload));
    assert.equal(r.req.body.proactive_consent, true);
  });
});
