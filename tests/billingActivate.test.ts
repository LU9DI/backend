/**
 * Testes unitários leves de regras de billing (sem Stripe real).
 */
import assert from 'assert';
import { resolvePlano, listPlanosPublicos, PLANOS } from '../stripeBilling.js';
import { planTemRelatorio, isTrialPlan } from '../lib/plans.js';
import { getTokenLimit, planTemIA } from '../lib/quota.js';
import { planPermiteUnidades } from '../lib/unidades.js';

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log('ok', name);
  } catch (e: any) {
    console.error('FAIL', name, e?.message || e);
    process.exitCode = 1;
  }
}

test('resolvePlano mensal e anual', () => {
  assert.equal(resolvePlano('pro')?.planDb, 'pro');
  assert.equal(resolvePlano('pro-anual')?.interval, 'year');
  assert.equal(resolvePlano('rei-anual')?.planDb, 'rei');
  assert.equal(resolvePlano('xyz'), null);
});

test('listPlanosPublicos tem 10 entradas', () => {
  const list = listPlanosPublicos();
  assert.equal(list.length, 10);
  assert.ok(list.every((p) => p.valueMonthly > 0));
});

test('PLANOS unitAmount coerente com display', () => {
  for (const k of Object.keys(PLANOS)) {
    const p = PLANOS[k];
    if (p.interval === 'month') {
      assert.equal(p.unitAmount, Math.round(p.displayMonthly * 100));
    }
  }
});

test('relatório e IA por plano', () => {
  assert.equal(planTemRelatorio('inicial'), false);
  assert.equal(planTemRelatorio('pro'), true);
  assert.equal(planTemRelatorio('trial'), true);
  assert.equal(planTemIA('inicial'), false);
  assert.equal(planTemIA('ultra'), true);
  assert.equal(planTemRelatorio('ultra-anual'), true);
  assert.equal(planTemRelatorio('enterprise'), true);
  assert.equal(planTemRelatorio('inicial-anual'), false);
  assert.equal(isTrialPlan('teste'), true);
});

test('tokens e unidades', () => {
  assert.equal(getTokenLimit('pro'), 0);
  assert.ok(getTokenLimit('rei') > getTokenLimit('ultra'));
  assert.equal(planPermiteUnidades('corporativo'), true);
  assert.equal(planPermiteUnidades('pro'), false);
  assert.equal(planPermiteUnidades('corporativo-anual'), true);
  assert.equal(planPermiteUnidades('enterprise'), true);
  assert.equal(PLANOS['inicial'].reviewLimit, 100);
  assert.equal(PLANOS['pro-anual'].reviewLimit, 300);
});

console.log('billingActivate.test done');
