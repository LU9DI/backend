/** Rate limits de checkout (anti card-testing / spam de ordens e QR). */
import rateLimit from 'express-rate-limit';

export const checkoutLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas tentativas de checkout. Aguarde alguns minutos.' },
});

/** Checkout transparente (cartão) é superfície de card testing: mais restrito. */
export const transparentCheckoutLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas tentativas de pagamento. Aguarde alguns minutos.' },
});

export const publicConsentLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas solicitações. Aguarde alguns minutos.' },
});
