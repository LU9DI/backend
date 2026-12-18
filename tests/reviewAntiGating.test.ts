import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { reviewOutcome, WHATSAPP_AVISO } from '../services/reviewService.js';

const URL = 'https://search.google.com/local/writereview?placeid=ChIJabc123456';

describe('anti-review-gating (backend Render)', () => {
  for (const rating of [1, 2, 3, 4, 5]) {
    it(`nota ${rating}: convite Google idêntico, sem destino por nota`, () => {
      const out = reviewOutcome(rating, URL);
      assert.equal(out.google_review_url, URL);
      assert.equal('destino' in out, false);
    });
  }
  it('recuperação WhatsApp só para notas baixas, sem condicionar o convite', () => {
    assert.deepEqual([1, 2, 3, 4, 5].map((r) => reviewOutcome(r, URL).recuperacao_whatsapp),
      [true, true, true, false, false]);
  });
  it('aviso neutro 1-3 oferece ajuda no WhatsApp, Google segue visível', () => {
    for (const r of [1, 2, 3]) {
      const out = reviewOutcome(r, URL);
      assert.equal(out.whatsapp_aviso, WHATSAPP_AVISO);
      assert.match(out.whatsapp_aviso!, /Se quiser ajuda/);
      assert.doesNotMatch(out.whatsapp_aviso!, /resolver antes|antes de avaliar/i);
      assert.equal(out.google_review_url, URL);
    }
    for (const r of [4, 5]) assert.equal(reviewOutcome(r, URL).whatsapp_aviso, null);
  });
  it('sem URL configurada: null igual para todas as notas', () => {
    for (const rating of [1, 2, 3, 4, 5]) assert.equal(reviewOutcome(rating, null).google_review_url, null);
  });
});
