import { createHash } from 'node:crypto';

const PIXEL_ID = 'G2fzasonBcgSk2DYkByo9m';
const CONVERSIONS_URL = `https://bzr.openai.com/v1/events?pid=${PIXEL_ID}`;

const browserEvents = {
  pageView: { type: 'page_viewed', data: { type: 'contents' } },
  trialCta: { type: 'custom', custom_event_name: 'focana_trial_cta', data: { type: 'custom' } },
  trialDownload: { type: 'custom', custom_event_name: 'focana_trial_download', data: { type: 'custom' } },
  monthlyCta: { type: 'custom', custom_event_name: 'focana_monthly_checkout_cta', data: { type: 'custom' } },
  lifetimeCta: { type: 'custom', custom_event_name: 'focana_lifetime_checkout_cta', data: { type: 'custom' } },
} as const;

type ConversionEvent = {
  id: string;
  type: string;
  custom_event_name?: string;
  timestamp_ms: number;
  oppref: string;
  source_url: string;
  action_source: 'web';
  opt_out: true;
  data: { type: string; plan_id?: string; amount?: number; currency?: string };
};

export function isChatGPTClickReference(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._~+/=:-]{1,2048}$/.test(value);
}

function conversionId(action: string, reference: string) {
  return 'focana-' + createHash('sha256').update(action + '\0' + reference).digest('hex');
}

export function buildBrowserConversion(action: unknown, oppref: unknown, now = Date.now()): ConversionEvent | null {
  if (typeof action !== 'string' || !Object.hasOwn(browserEvents, action) || !isChatGPTClickReference(oppref)) {
    return null;
  }

  // Count each funnel milestone once per ad click, even if a downloader retries.
  return {
    id: conversionId(action, oppref),
    ...browserEvents[action as keyof typeof browserEvents],
    timestamp_ms: now,
    oppref,
    source_url: action === 'trialDownload' ? 'https://focana.app/download' : 'https://focana.app/',
    action_source: 'web',
    opt_out: true,
  };
}

type LemonOrder = {
  meta?: { event_name?: string; test_mode?: boolean; custom_data?: { focana_ad_oppref?: unknown; source?: string } };
  data?: {
    id?: string;
    attributes?: {
      status?: string;
      test_mode?: boolean;
      created_at?: string;
      currency?: string;
      total?: number;
      tax?: number;
      total_usd?: number;
      tax_usd?: number;
      first_order_item?: { variant_id?: number | string };
    };
  };
};

// Called only after the existing Lemon Squeezy webhook signature is verified.
export function buildPaidConversion(payload: LemonOrder, now = Date.now()): ConversionEvent | null {
  const attributes = payload.data?.attributes;
  const customData = payload.meta?.custom_data;
  const oppref = customData?.focana_ad_oppref;
  const orderId = payload.data?.id;
  const variant = String(attributes?.first_order_item?.variant_id ?? '');
  const plan = variant === '1442573' ? 'monthly' : variant === '1611321' ? 'lifetime' : null;

  if (
    payload.meta?.event_name !== 'order_created' || payload.meta.test_mode ||
    attributes?.test_mode || attributes?.status !== 'paid' || !plan ||
    customData?.source === 'friends_and_family' ||
    !orderId || !isChatGPTClickReference(oppref)
  ) {
    return null;
  }

  const usdTotal = attributes.total_usd ?? (attributes.currency === 'USD' ? attributes.total : undefined);
  const usdTax = attributes.tax_usd ?? (attributes.currency === 'USD' ? attributes.tax : undefined);
  if (typeof usdTotal !== 'number' || typeof usdTax !== 'number') return null;
  const amount = usdTotal - usdTax;
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;

  // An order webhook may be delivered again. Its stable order-based ID deduplicates delivery.
  const timestamp = attributes.created_at ? Date.parse(attributes.created_at) : now;
  if (!Number.isFinite(timestamp) || timestamp < now - 7 * 86400000 || timestamp > now + 600000) return null;

  return {
    id: conversionId(plan, orderId),
    type: plan === 'monthly' ? 'subscription_created' : 'order_created',
    timestamp_ms: timestamp,
    oppref,
    source_url: 'https://focana.app/',
    action_source: 'web',
    opt_out: true,
    data: {
      type: plan === 'monthly' ? 'plan_enrollment' : 'contents',
      ...(plan === 'monthly' ? { plan_id: 'monthly' } : {}),
      amount,
      currency: 'USD',
    },
  };
}

export async function sendChatGPTAdsConversion(
  event: ConversionEvent,
  { apiKey = process.env.OPENAI_ADS_CONVERSIONS_API_KEY, validateOnly = false, fetcher = fetch } = {},
) {
  if (!apiKey) return { ok: false, status: 503 };

  try {
    const response = await fetcher(CONVERSIONS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ validate_only: validateOnly, integration_source: 'focana_web', events: [event] }),
      signal: AbortSignal.timeout(4000),
    });
    return { ok: response.ok, status: response.status };
  } catch {
    return { ok: false, status: 502 };
  }
}
