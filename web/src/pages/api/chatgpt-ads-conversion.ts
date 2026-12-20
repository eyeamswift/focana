import type { APIRoute } from 'astro';
import { buildBrowserConversion, sendChatGPTAdsConversion } from '../../lib/chatgptAdsConversions';
import { hasJsonContentType, isTrustedOrigin } from '../../lib/requestSecurity';

export const prerender = false;

export const POST: APIRoute = async ({ request, url }) => {
  if (!isTrustedOrigin(request)) return new Response(null, { status: 403 });
  if (!hasJsonContentType(request)) return new Response(null, { status: 415 });

  let body;
  try {
    const text = await request.text();
    if (text.length > 4096) return new Response(null, { status: 413 });
    body = JSON.parse(text);
  } catch {
    return new Response(null, { status: 400 });
  }

  const event = buildBrowserConversion(body?.action, body?.oppref);
  if (!event) return new Response(null, { status: 400 });

  // The validation mode checks the live API credential and payload without recording an event.
  const result = await sendChatGPTAdsConversion(event, { validateOnly: url.searchParams.get('validate_only') === 'true' });
  if (!result.ok) {
    console.warn('[chatgpt-ads] Conversion request failed', result.status);
    return new Response(null, { status: 502 });
  }

  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
};
