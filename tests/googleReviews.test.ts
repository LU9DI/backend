import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlaceId, writeReviewUrl, channelReviewLinks, getGoogleProfile, fetchPlaceRating } from '../services/googleReviews.js';

test('parsePlaceId: id puro, writereview e maps !1s', () => {
  assert.equal(parsePlaceId('ChIJN1t_tDeuEmsRUsoyG83frY4'), 'ChIJN1t_tDeuEmsRUsoyG83frY4');
  assert.equal(parsePlaceId('https://search.google.com/local/writereview?placeid=ChIJabc123456'), 'ChIJabc123456');
  assert.equal(parsePlaceId('https://www.google.com/maps/place/X/data=!4m2!3m1!1sChIJxyz987654'), 'ChIJxyz987654');
  assert.equal(parsePlaceId('https://g.page/r/abc/review'), null);
  assert.equal(parsePlaceId(''), null);
});

test('writeReviewUrl: place_id gera link direto, fallback preserva url', () => {
  assert.equal(writeReviewUrl('ChIJabc123456'), 'https://search.google.com/local/writereview?placeid=ChIJabc123456');
  assert.equal(writeReviewUrl(null, 'https://g.page/r/abc/review'), 'https://g.page/r/abc/review');
  assert.equal(writeReviewUrl(null, 'javascript:alert(1)'), null);
});

test('links por canal iguais p/ todos, sem filtro de nota', () => {
  const links = channelReviewLinks('https://filtraai.com/', 'empresa-x');
  assert.equal(links.qr, 'https://filtraai.com/avaliacao/empresa-x?canal=qr');
  assert.equal(links.whatsapp, 'https://filtraai.com/avaliacao/empresa-x?canal=whatsapp');
  assert.equal(links['pos-pendencia'], 'https://filtraai.com/avaliacao/empresa-x?canal=pos-pendencia');
});

test('sem chave Places: rating null, link funciona (fallback gracioso)', async () => {
  const profile = await getGoogleProfile(
    { id: 'e1', google_place_id: 'ChIJabc123456', google_review_url: null },
    { run: async () => {}, exec: async () => {} },
    {},
    (async () => { throw new Error('não deve chamar'); }) as any,
  );
  assert.equal(profile.rating, null);
  assert.match(profile.write_review_url || '', /writereview/);
  assert.equal(await fetchPlaceRating('ChIJabc123456', {}), null);
});

test('cache fresco não chama Places; stale busca e grava', async () => {
  let calls = 0;
  const fetchFn = (async () => {
    calls++;
    return { ok: true, json: async () => ({ rating: 4.8, userRatingCount: 123 }) };
  }) as any;
  const db = { run: async () => {}, exec: async () => {} };
  const fresh = await getGoogleProfile(
    { id: 'e1', google_place_id: 'ChIJabc123456', google_rating: 4.5, google_rating_count: 10, google_rating_updated_at: new Date().toISOString() },
    db, { GOOGLE_MAPS_API_KEY: 'k' }, fetchFn,
  );
  assert.equal(fresh.rating, 4.5);
  assert.equal(calls, 0);
  const stale = await getGoogleProfile(
    { id: 'e1', google_place_id: 'ChIJabc123456', google_rating: 4.5, google_rating_count: 10, google_rating_updated_at: '2020-01-01T00:00:00Z' },
    db, { GOOGLE_MAPS_API_KEY: 'k' }, fetchFn,
  );
  assert.equal(stale.rating, 4.8);
  assert.equal(stale.rating_count, 123);
  assert.equal(stale.rating_source, 'places');
});
