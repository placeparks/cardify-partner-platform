import { cookies } from "next/headers"
import { createServerClient, type CookieOptions } from "@supabase/ssr"
import { supabaseAdmin } from "@/lib/supabase-admin"
import { resendConfig, sendResendMessage } from "./resend-mailer.mjs"
import { widgetSnippet } from "@/lib/widget-access"

export type PartnershipStatus = "pending" | "approved" | "declined"

export type PartnershipRequest = {
  id: string
  user_id: string
  email: string
  full_name: string | null
  business_name: string
  website_url: string
  audience: string | null
  proposed_percentage: number
  approved_percentage: number | null
  status: PartnershipStatus
  admin_notes: string | null
  widget_partner_key: string | null
  stripe_account_id: string | null
  stripe_onboarding_complete: boolean | null
  widget_email_sent_at: string | null
  created_at: string
  reviewed_at: string | null
  api_blocked_at?: string | null
}

const DEFAULT_ADMIN_EMAILS = [
  "mirachannan@gmail.com",
  "kainatkhankhosa@gmail.com",
  "placeparks@gmail.com",
]

export async function getSignedInUser() {
  const store = await cookies()
  const supabase = createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    cookies: { getAll: () => store.getAll(), setAll: (values: {name:string;value:string;options:CookieOptions}[]) => { values.forEach(({name,value,options}) => store.set(name,value,options)) } },
  })
  const { data: { user }, error } = await supabase.auth.getUser()
  return { supabase, user: error ? null : user }
}

export function getAdminEmails() {
  const configured = process.env.PARTNERSHIP_ADMIN_EMAILS
    ?.split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean)

  return configured?.length ? configured : DEFAULT_ADMIN_EMAILS
}

export async function isPartnershipAdmin(userId: string, email?: string | null) {
  const normalizedEmail = email?.toLowerCase() || ""
  if (getAdminEmails().includes(normalizedEmail)) return true

  const { data } = await supabaseAdmin
    .from("admins")
    .select("user_id, email")
    .or(`user_id.eq.${userId},email.eq.${normalizedEmail}`)
    .maybeSingle()

  return Boolean(data)
}

export function makePartnerKey() {
  return `partner_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`
}

export function makeWidgetSnippet(partnerKey: string) {
  const origin = process.env.NEXT_PUBLIC_TCGPLAYTEST_APP_URL || process.env.NEXT_PUBLIC_CARDIFY_APP_URL || "https://partners.tcgplaytest.com"
  return widgetSnippet(origin, process.env.TCGPLAYTEST_CHECKOUT_ORIGIN || "https://www.tcgplaytest.com", partnerKey)
}

async function sendNotificationMessage(input: { to: string; subject: string; text: string }) {
  try {
    const id = await sendResendMessage({ ...resendConfig((name: string) => process.env[name]), ...input, senderName: 'TCGPlaytest Partnerships' });
    return { sent: true, messageId: id };
  } catch {
    return { sent: false, reason: 'Notification delivery was not confirmed. Check the Resend configuration and delivery logs before resending.' };
  }
}

export async function sendDecisionEmail(request: PartnershipRequest) {
  const approved = request.status === "approved"
  const subject = approved ? "Your TCGPlaytest partnership is approved" : "TCGPlaytest partnership update"
  const text = approved
    ? `Hi ${request.full_name || request.business_name},\n\nYour TCGPlaytest partnership is approved.\n\nSign in to your TCGPlaytest dashboard to copy your widget code, accept the partner terms, and connect finished card images to your personalized widget. The widget needs no secret API key or partner storage. Server API keys are available separately. No Stripe Connect account is required.\n\nTCGPlaytest`
    : `Hi ${request.full_name || request.business_name},\n\nThanks for applying to become a TCGPlaytest partner. We are not able to approve this application right now.\n\n${request.admin_notes ? `Notes: ${request.admin_notes}\n\n` : ""}TCGPlaytest`

  return sendNotificationMessage({ to: request.email, subject, text })
}

export async function sendRejectionEmail(request: PartnershipRequest, reason: string) {
  return sendNotificationMessage({
    to: request.email,
    subject: "Your TCGPlaytest partner access has been rejected",
    text: `Hi ${request.full_name || request.business_name},\n\nYour TCGPlaytest partner access has been rejected. Your API keys and checkout widget can no longer create orders. Open carts and unshipped manufacturing orders are on hold.\n\nReason:\n${reason}\n\nPlease reply to this email if you have questions about this decision. Existing payments and any refunds are reviewed separately.\n\nTCGPlaytest Partnerships`,
  })
}

export async function sendWidgetReadyEmail(request: PartnershipRequest) {
  if (request.status !== "approved" || request.api_blocked_at) {
    return { sent: false, reason: "Partner access is unavailable." }
  }

  const widgetCode = request.widget_partner_key ? makeWidgetSnippet(request.widget_partner_key) : "Copy your personalized widget from the partner dashboard after accepting the terms."
  const dashboardUrl = (process.env.NEXT_PUBLIC_TCGPLAYTEST_APP_URL || process.env.NEXT_PUBLIC_CARDIFY_APP_URL || process.env.CARDIFY_APP_URL || "https://partners.tcgplaytest.com").replace(/\/$/, "")
  const subject = "Your TCGPlaytest widget and API access are ready"
  const text = `Hi ${request.full_name || request.business_name},

Your application is complete. Sign in and accept the current partner terms before using the widget or API. No manual approval or Stripe Connect account is required.

YOUR WIDGET
${widgetCode}

The public partner code identifies your account. Connect finished front/back images and quantities in your frontend; TCGPlaytest handles storage, validation and checkout. No secret API key or partner storage is required for the widget. Register each HTTPS website origin in the dashboard. Setup guide:
${dashboardUrl}/docs#widget

OPTIONAL SERVER API
Create test/live secret keys only if you choose the server API integration. Keep them on your server. Create a cart, poll validation, then follow the checkout URL.

${dashboardUrl}/dashboard

Partners must not knowingly send unlawful or infringing content, must remove and stop sending notified content, and must cooperate on complaints. Customers certify reproduction rights at checkout. We may refuse, hold or cancel orders and suspend repeat offenders.

TCGPlaytest`

  return sendNotificationMessage({ to: request.email, subject, text })
}
