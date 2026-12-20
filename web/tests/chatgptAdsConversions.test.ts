import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import {
  buildBrowserConversion,
  buildPaidConversion,
  sendChatGPTAdsConversion,
} from '../src/lib/chatgptAdsConversions.ts';

const now = Date.parse('2026-12-20T20:00:00Z');
const oppref = 'opaque_click_id-1';
const order = {
  meta: { event_name: 'order_created', custom_data: { focana_ad_oppref: oppref } },
  data: {
    id: '1234',
    attributes: {
      status: 'paid',
      created_at: new Date(now).toISOString(),
      total_usd: 1100,
      tax_usd: 100,
      first_order_item: { variant_id: 1442573 },
    },
  },
};

test('browser milestones use the configured event names and deduplicate by click and action', () => {
  const events = [
    ['trialCta', 'focana_trial_cta'],
    ['trialDownload', 'focana_trial_download'],
    ['monthlyCta', 'focana_monthly_checkout_cta'],
    ['lifetimeCta', 'focana_lifetime_checkout_cta'],
  ] as const;
  const ids = new Set<string>();
  for (const [action, name] of events) {
    const event = buildBrowserConversion(action, oppref, now)!;
    assert.equal(event.type, 'custom');
    assert.equal(event.custom_event_name, name);
    assert.equal(event.oppref, oppref);
    assert.equal(event.opt_out, true);
    assert.equal(event.id, buildBrowserConversion(action, oppref, now + 1)?.id);
    assert.notEqual(event.id, buildBrowserConversion(action, 'another_click', now)?.id);
    ids.add(event.id);
  }
  assert.equal(ids.size, 4);
  assert.equal(buildBrowserConversion('pageView', oppref, now)?.type, 'page_viewed');
  assert.equal(buildBrowserConversion('monthlyPurchase', oppref, now), null);
  assert.equal(buildBrowserConversion('trialDownload', 'user@example.com', now), null);
});

test('only eligible paid orders produce subscription or lifetime purchase conversions', () => {
  const monthly = buildPaidConversion(order, now)!;
  assert.equal(monthly.type, 'subscription_created');
  assert.deepEqual(monthly.data, { type: 'plan_enrollment', amount: 1000, currency: 'USD', plan_id: 'monthly' });
  assert.equal(monthly.id, buildPaidConversion(order, now + 1000)?.id);
  assert.equal(monthly.oppref, oppref);
  assert.ok(!JSON.stringify(monthly).includes('1234'));

  const lifetime = structuredClone(order);
  lifetime.data.attributes.first_order_item.variant_id = 1611321;
  lifetime.data.attributes.total_usd = 7900;
  lifetime.data.attributes.tax_usd = 0;
  const purchase = buildPaidConversion(lifetime, now)!;
  assert.equal(purchase.type, 'order_created');
  assert.deepEqual(purchase.data, { type: 'contents', amount: 7900, currency: 'USD' });

  assert.equal(buildPaidConversion({ ...order, meta: { ...order.meta, test_mode: true } }, now), null);
  assert.equal(buildPaidConversion({ ...order, meta: { event_name: 'order_created' } }, now), null);
  assert.equal(buildPaidConversion({ ...order, meta: { ...order.meta, event_name: 'subscription_created' } }, now), null);
  assert.equal(buildPaidConversion({ ...order, data: { ...order.data, attributes: { ...order.data.attributes, status: 'pending' } } }, now), null);
});

test('conversion request contains only the allowed event data and keeps the credential in the header', async () => {
  const event = buildBrowserConversion('trialDownload', oppref, now)!;
  const fetcher: typeof fetch = async (url, options) => {
    assert.equal(String(url), 'https://bzr.openai.com/v1/events?pid=G2fzasonBcgSk2DYkByo9m');
    assert.equal(new Headers(options?.headers).get('Authorization'), 'Bearer fake-server-key');
    assert.deepEqual(JSON.parse(String(options?.body)), {
      validate_only: true,
      integration_source: 'focana_web',
      events: [event],
    });
    return new Response(null, { status: 200 });
  };
  assert.deepEqual(await sendChatGPTAdsConversion(event, { apiKey: 'fake-server-key', validateOnly: true, fetcher }), { ok: true, status: 200 });
});

test('click attribution follows the visit through the download and checkout links', () => {
  const script = readFileSync(new URL('../src/components/GoogleTag.astro', import.meta.url), 'utf8')
    .match(/<script is:inline>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const storage = new Map<string, string>();
  const captured: Array<{ action: string; oppref: string }> = [];

  function visit(path: string, globalPrivacyControl = false) {
    const location = new URL(path, 'https://focana.app');
    const window: any = {
      location,
      localStorage: {
        setItem: (key: string, value: string) => storage.set(key, value),
        getItem: (key: string) => storage.get(key),
        removeItem: (key: string) => storage.delete(key),
      },
    };
    vm.runInNewContext(script!, {
      window,
      document: { referrer: '', createElement: () => ({}), head: { appendChild: () => {} } },
      navigator: { globalPrivacyControl },
      URL,
      fetch: async (_: string, options: RequestInit) => {
        captured.push(JSON.parse(String(options.body)));
        return new Response(null, { status: 204 });
      },
    });
    return window;
  }

  const landing = visit('/?oppref=' + oppref);
  landing.focanaTrackAdsConversion('trialCta');
  const checkout = new URL(landing.focanaChatGPTCheckoutUrl('https://focana.lemonsqueezy.com/checkout/buy/123?enabled=1442573'));
  assert.equal(checkout.searchParams.get('checkout[custom][focana_ad_oppref]'), oppref);
  assert.equal(checkout.searchParams.get('enabled'), '1442573');
  assert.equal(landing.focanaChatGPTCheckoutUrl('https://example.com/checkout'), 'https://example.com/checkout');

  visit('/download').focanaTrackAdsConversion('trialDownload');
  assert.deepEqual(captured, [
    { action: 'pageView', oppref },
    { action: 'trialCta', oppref },
    { action: 'trialDownload', oppref },
  ]);
  assert.equal(visit('/download?email=user@example.com').focanaTrackAdsConversion, undefined);
  visit('/download', true).focanaTrackAdsConversion('trialDownload');
  assert.equal(captured.length, 3);
  assert.equal(storage.size, 0);
});
