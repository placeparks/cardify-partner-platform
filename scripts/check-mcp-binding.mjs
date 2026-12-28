// Use a protected operator environment with a trusted Supabase endpoint.
// Never forward a storefront key to the partner, a log, or a query.
import { createHash } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import assert from 'node:assert/strict'

const { SUPABASE_SERVICE_KEY, NEXT_PUBLIC_SUPABASE_URL, MCP_PARTNER_API_KEY, MCP_PARTNER_ID } = process.env
if (!/^tcgp_live_[a-f0-9]{64}$/.test(MCP_PARTNER_API_KEY || '') ||
    !/^[a-f0-9-]{36}$/.test(MCP_PARTNER_ID || '') || !SUPABASE_SERVICE_KEY ||
    !/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/.test(NEXT_PUBLIC_SUPABASE_URL || '')) {
  throw new Error('Provide the approved partner UUID, storefront credential and project settings.')
}
const db = createClient(NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } })
const {data,error}=await db.from('partner_api_keys')
  .select('id,partner_id,partner:partnership_requests(status,api_blocked_at,access_revoked_at)')
  .eq('partner_id',MCP_PARTNER_ID).eq('mode','live').is('revoked_at',null)
  .eq('key_hash',createHash('sha256').update(MCP_PARTNER_API_KEY).digest('hex')).single()
assert.ok(!error && data?.partner?.status === 'approved' && !data.partner.api_blocked_at && !data.partner.access_revoked_at,
  'Stop. Could not confirm exactly one approved credential for this partner.')
console.log('Verified non-secret IDs for the migration', { partner_id: data.partner_id, key_id: data.id })
