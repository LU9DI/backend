/**
 * Google Reviews — fase 1 (14/12/2026). Nota no Google é pilar do produto.
 *
 * Sem review gating: o convite/link de avaliação é igual para todos os
 * clientes, sem filtrar por nota e sem incentivo (política do Google).
 * Feedback privado é opção adicional, nunca substituto do Google.
 *
 * - place_id estruturado por empresa (derivado do link ou informado).
 * - Link direto de avaliação: search.google.com/local/writereview?placeid=
 * - Nota/contagem reais via Places API (New), cache em banco (24h padrão,
 *   GOOGLE_RATING_CACHE_HOURS). Chave: GOOGLE_MAPS_API_KEY (ou
 *   GOOGLE_PLACES_API_KEY / GOOGLE_API_KEY, mesma da aquisição). Sem chave
 *   ou sem place_id, degrada gracioso: rating null, link segue funcionando.
 * - Links de avaliação por canal (?canal=qr|whatsapp|pos-pendencia|painel)
 *   para medir conversão sem filtrar quem recebe o convite.
 */
import { getDb } from '../lib/db.js';

export type GoogleProfile = {
  place_id: string | null;
  write_review_url: string | null;
  rating: number | null;
  rating_count: number | null;
  rating_updated_at: string | null;
  rating_source: 'places' | 'cache' | null;
};

const PLACE_ID_RE = /^[A-Za-z0-9_-]{10,300}$/;

/** Extrai place_id de um link do Google ou aceita o id puro. */
export function parsePlaceId(input?: string | null): string | null {
  const raw = String(input || '').trim();
  if (!raw) return null;
  if (PLACE_ID_RE.test(raw) && !raw.includes('.')) return raw;
  try {
    const url = new URL(raw);
    const q = url.searchParams.get('placeid') || url.searchParams.get('place_id');
    if (q && PLACE_ID_RE.test(q)) return q;
    // Links maps com !1s<place_id> no path/data.
    const m = raw.match(/!1s([A-Za-z0-9_-]{10,300})/);
    if (m) return m[1];
  } catch { /* não é URL */ }
  return null;
}

export function writeReviewUrl(placeId?: string | null, fallbackUrl?: string | null): string | null {
  if (placeId) return `https://search.google.com/local/writereview?placeid=${encodeURIComponent(placeId)}`;
  const fb = String(fallbackUrl || '').trim();
  return /^https?:\/\//i.test(fb) ? fb : null;
}

export const REVIEW_CHANNELS = ['qr', 'whatsapp', 'pos-pendencia', 'painel'] as const;
export function channelReviewLink(base: string, ref: string, canal: string): string {
  const c = (REVIEW_CHANNELS as readonly string[]).includes(canal) ? canal : 'painel';
  return `${base.replace(/\/$/, '')}/avaliacao/${ref}?canal=${c}`;
}
export function channelReviewLinks(base: string, ref: string): Record<string, string> {
  return Object.fromEntries(REVIEW_CHANNELS.map((c) => [c, channelReviewLink(base, ref, c)]));
}

let schemaReady = false;
export async function ensureGoogleReviewsSchema(db: any = getDb()): Promise<void> {
  if (schemaReady) return;
  for (const [col, def] of [
    ['google_place_id', 'TEXT'],
    ['google_rating', 'REAL'],
    ['google_rating_count', 'INTEGER'],
    ['google_rating_updated_at', 'TEXT'],
  ] as const) {
    try { await db.exec(`ALTER TABLE empresas ADD COLUMN ${col} ${def}`); } catch { /* já existe */ }
  }
  schemaReady = true;
}

function placesKey(env: NodeJS.ProcessEnv = process.env): string {
  return String(env.GOOGLE_MAPS_API_KEY || env.GOOGLE_PLACES_API_KEY || env.GOOGLE_API_KEY || '').trim();
}

export async function fetchPlaceRating(
  placeId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: typeof fetch = fetch,
): Promise<{ rating: number; rating_count: number } | null> {
  const key = placesKey(env);
  if (!key || !placeId) return null;
  try {
    const res = await fetchFn(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
      headers: { 'x-goog-api-key': key, 'x-goog-fieldmask': 'rating,userRatingCount' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    const rating = Number(data?.rating);
    const count = Number(data?.userRatingCount);
    if (!Number.isFinite(rating)) return null;
    return { rating, rating_count: Number.isFinite(count) ? Math.trunc(count) : 0 };
  } catch { return null; }
}

/** Perfil Google da empresa com cache; nunca lança (fallback gracioso). */
export async function getGoogleProfile(
  empresa: any,
  db: any = getDb(),
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: typeof fetch = fetch,
): Promise<GoogleProfile> {
  const placeId = empresa?.google_place_id || parsePlaceId(empresa?.google_review_url);
  const base: GoogleProfile = {
    place_id: placeId || null,
    write_review_url: writeReviewUrl(placeId, empresa?.google_review_url),
    rating: empresa?.google_rating != null ? Number(empresa.google_rating) : null,
    rating_count: empresa?.google_rating_count != null ? Number(empresa.google_rating_count) : null,
    rating_updated_at: empresa?.google_rating_updated_at || null,
    rating_source: empresa?.google_rating != null ? 'cache' : null,
  };
  if (!placeId) return base;
  const cacheHours = Math.max(1, Number(env.GOOGLE_RATING_CACHE_HOURS || 24));
  const updated = base.rating_updated_at ? Date.parse(base.rating_updated_at) : NaN;
  const fresh = Number.isFinite(updated) && Date.now() - updated < cacheHours * 3600_000;
  if (fresh && base.rating != null) return base;
  const live = await fetchPlaceRating(placeId, env, fetchFn);
  if (!live) return base;
  const now = new Date().toISOString();
  try {
    await ensureGoogleReviewsSchema(db);
    await db.run(
      `UPDATE empresas SET google_place_id = ?, google_rating = ?, google_rating_count = ?, google_rating_updated_at = ? WHERE id = ?`,
      [placeId, live.rating, live.rating_count, now, empresa.id],
    );
  } catch { /* cache é best-effort */ }
  return { ...base, rating: live.rating, rating_count: live.rating_count, rating_updated_at: now, rating_source: 'places' };
}
