import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'

const source = readFileSync(new URL('../lib/mcp-receipt.ts', import.meta.url), 'utf8')
  .replace('import { MCP_MAX_CARDS } from "../utils/mcpPricing"', 'const MCP_MAX_CARDS = 10000')
  .replace('import { ApiError } from "./manufacturing-contract"', 'class ApiError extends Error { constructor(status, code) { super(code); this.status=status } }')
const { isMcpCart, cartCardLimit, pricingChannelForRequest, requireMcpOperation } =
  await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'))

const key = { id: 'dedicated', partner_id: 'shop', partner: { id: 'shop' }, mode: 'live', mcp_partner_id: 'shop' }
const hosted = { customer_payment_only: true, settlement: 'hosted' }
test('only an explicit grant selects MCP on prepare, regardless of caller attributes', () => {
  assert.equal(pricingChannelForRequest(key, hosted), 'mcp')
  const claim = { ...hosted, pricing_channel:'mcp', mode:'live', idempotency_key: 'mcp:'+'a'.repeat(64) }
  for (const id of ['shop','ordinary']) {
    const plain = { ...key, id: 'standard', partner_id: id, partner: { id }, mcp_partner_id: null }
    assert.equal(pricingChannelForRequest(plain, claim), 'partner')
    assert.doesNotThrow(() => requireMcpOperation(plain))
  }
  const { pricing_channel, ...legacy } = claim
  assert.equal(isMcpCart(legacy), false)
  assert.equal(cartCardLimit(legacy), 1000)
})
test('invalid integration identity and forbidden operations fail closed', () => {
  for (const patch of [{mode:'test'}, {revoked_at:'now'}, {partner_id:'other'}, {partner:{id:'other'}}, {id:null}])
    assert.throws(() => pricingChannelForRequest({...key, ...patch}, hosted), {status:403})
  for (const op of ['upload','status','prepare']) requireMcpOperation(key, op)
  for (const op of [undefined,'prepaid','orders','unknown']) assert.throws(() => requireMcpOperation(key,op), {status:403})
  for (const patch of [{settlement:'prepaid'}, {settlement:'connect'}, {customer_payment_only:false}, {customer_payment_only:'true'}])
    assert.throws(() => pricingChannelForRequest(key,{...hosted,...patch}), {status:403})
})
test('the persisted channel controls pricing and limits independently of idempotency', () => {
  const persisted = { ...hosted, mode:'live', pricing_channel:'mcp' }
  assert.equal(cartCardLimit(persisted), 10000)
  for (const patch of [{mode:'test'}, {pricing_channel:'partner'}, {customer_payment_only:false}, {connect_account_id:'connected'}, {settlement:'prepaid'}])
    assert.equal(isMcpCart({...persisted,...patch}),false)
})
