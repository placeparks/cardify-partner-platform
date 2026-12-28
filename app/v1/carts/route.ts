import { cartCardLimit, isMcpCart, pricingChannelForRequest } from "@/lib/mcp-receipt"
import { NextResponse } from "next/server"
import { supabaseAdmin as db } from "@/lib/supabase-admin"
import { api, authenticate, checked, digest, json, publicCart, secret } from "@/lib/partner-api"
import { ApiError, DEFAULT_CARD_BACK_PATH, partnerReturnUrl, validateCart } from "@/lib/manufacturing-contract"
import { assertUploadOwner } from "@/lib/partner-uploads"
import { scheduleCartValidation } from "@/lib/validation-dispatch"
import { prepaidKey, prepaidName } from '@/lib/prepaid-contract'
import { readyConnect, connectMode } from '@/lib/connect'

export const runtime = "nodejs"
export const maxDuration = 300
export async function POST(request: Request) { return api(async () => {
  const key = await authenticate(request, { operation: 'prepare' })
  if (key.mode === "live" && (process.env.PARTNER_LIVE_ENABLED !== "true" || !(Number(process.env.PARTNER_MIN_IMAGE_WIDTH)>0) || !(Number(process.env.PARTNER_MIN_IMAGE_HEIGHT)>0))) throw new ApiError(503,"live_not_enabled","Live handoff awaits production configuration")
  const idempotency = request.headers.get("idempotency-key")
  if (!idempotency || !/^[\x21-\x7e]{1,200}$/.test(idempotency)) throw new ApiError(400, "invalid_request", "Idempotency-Key is required (1–200 printable characters)")
  const raw = await json(request)
  const pricingChannel = pricingChannelForRequest(key, raw)
  const limit = cartCardLimit({ customer_payment_only: raw?.customer_payment_only,
    mode: key.mode, pricing_channel: pricingChannel, settlement: raw?.settlement ?? 'hosted' },
    Number(process.env.PARTNER_MAX_CARDS || 1000))
  const body = validateCart(raw, limit, new URL(DEFAULT_CARD_BACK_PATH, request.url).href)
  if (body.settlement === 'prepaid') {
    prepaidKey(key)
    const account=checked(await db.from(prepaidName('partner_credit_accounts')).select('terms_version').eq('partner_id',key.partner_id).maybeSingle())
    if (!account) throw new ApiError(403,'prepaid_terms_required','Enable prepaid fulfillment in your dashboard first.')
  }
  const returnUrl = partnerReturnUrl(body.return_url, key.partner.website_url)
  const requestHash = digest(JSON.stringify(body))
  const existing = checked(await db.from("partner_carts").select("*").eq("partner_id", key.partner_id).eq("mode", key.mode).eq("idempotency_key", idempotency).maybeSingle())
  const verifyChannel = (stored: any) => {
    if (stored.pricing_channel !== pricingChannel || isMcpCart(stored) !== (pricingChannel === 'mcp')
      || (pricingChannel === 'mcp' && stored.api_key_id !== key.id)) {
      throw new ApiError(409, 'idempotency_conflict', 'Cart belongs to a different integration.')
    }
  }
  if (existing) {
    verifyChannel(existing)
    // Older URL-flow requests normalized an omitted certification to null.
    const legacyRequestHash = digest(JSON.stringify({ ...body, certification: null }))
    if (existing.request_hash !== requestHash && existing.request_hash !== legacyRequestHash) throw new ApiError(409, "idempotency_conflict", "That key was used with different manufacturing instructions")
    return NextResponse.json(publicCart(existing), { status: existing.status === "validating" ? 202 : 200, headers: { "Cache-Control": "no-store", "Retry-After": "3" } })
  }
  let connect: any = null
  if (body.settlement === 'connect' && key.mode === 'live') {
    connect = await readyConnect(key.partner)
  }
  for (const item of body.items) {
    assertUploadOwner(item.image_url, key)
    assertUploadOwner(item.back_image_url, key)
  }
  const origin = key.mode === "test" ? new URL(request.url).origin : process.env.TCGPLAYTEST_CHECKOUT_ORIGIN
  if (!origin) throw new ApiError(503, "checkout_unavailable", "Live checkout is not configured")
  const token = secret("")
  const id = secret("cart_")
  const now = new Date()
  const expiryHours = Number(process.env.PARTNER_CART_EXPIRY_HOURS || 168)
  const retentionDays = Number(process.env.PARTNER_ARTWORK_RETENTION_DAYS || 30)
  if (!Number.isInteger(expiryHours) || expiryHours < 1 || expiryHours > 168 || !Number.isInteger(retentionDays) || retentionDays < 0 || retentionDays > 365) throw new ApiError(503, "configuration_error", "Artwork retention configuration is invalid")
  const cart = { id, partner_id: key.partner_id, api_key_id: key.id, mode: key.mode, status: "validating", external_ref: body.external_ref,
    ...(body.customer_payment_only === true ? { customer_payment_only: true } : {}),
    settlement: body.settlement === 'connect' ? 'hosted' : body.settlement || 'hosted',
    ...(body.settlement === 'connect' && key.mode === 'test' ? { sandbox_retail_cents: body.retail_amount_cents } : {}),
    connect_retail_cents: connect ? body.retail_amount_cents : null, connect_account_id: connect?.stripe_account_id || null, connect_payment_mode: connect ? connectMode() : null,
    card_count: body.card_count, card_stock: body.card_stock, affiliate_code: ['prepaid','connect'].includes(body.settlement) ? null : key.partner.checkout_affiliate_code || null, return_url: returnUrl,
    partner_terms_version: key.partner.terms_version, partner_terms_accepted_at: key.partner.terms_accepted_at,
    certification: null, certification_text: {}, submitted_by: key.partner.user_id,
    flow_version: 2, validation_done: 0, validation_total: 0, validation_errors: [], retention_days: retentionDays,
    idempotency_key: idempotency, request_hash: requestHash, checkout_token_hash: digest(token),
    checkout_url: `${origin.replace(/\/$/, "")}/partner-checkout/${token}`, order_id: null,
    created_at: now.toISOString(), expires_at: new Date(now.getTime() + expiryHours * 3600_000).toISOString() }
  const files = body.items.flatMap((item: any, index: number) => [
    { item_index: index, side: "front", quantity: item.quantity, source_url: item.image_url, source_origin: new URL(item.image_url).origin, expected_sha256: item.sha256 },
    { item_index: index, side: "back", quantity: item.quantity, source_url: item.back_image_url, source_origin: new URL(item.back_image_url).origin, expected_sha256: item.back_sha256 },
  ])
  const result = checked(await db.rpc("partner_create_cart", { p_cart: cart, p_files: files }))
  if (result.conflict) throw new ApiError(409, "idempotency_conflict", "That key was used with different manufacturing instructions")
  if (result.blocked) throw new ApiError(403, "content_blocked", "A submitted file is blocked")
  // Return 202 immediately, then run the leased queue worker after the response.
  // Comparing IDs also prevents concurrent idempotent POSTs starting extra runs.
  verifyChannel(result)
  scheduleCartValidation(result, id)
  return NextResponse.json(publicCart(result), { status: result.status === "validating" ? 202 : 200, headers: { "Cache-Control": "no-store", "Retry-After": "3" } })
}) }
