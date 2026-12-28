import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import ts from 'typescript'

const moduleUrl = text => `data:text/javascript;base64,${Buffer.from(text).toString('base64')}`
async function load(path, replacements = {}) {
  let js = ts.transpileModule(await readFile(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText
  for (const [from, to] of Object.entries(replacements)) js = js.replaceAll(`"${from}"`, JSON.stringify(to)).replaceAll(`'${from}'`, JSON.stringify(to))
  return moduleUrl(js)
}
const features = await load('../lib/partner-features.ts')
const next = moduleUrl('export const NextResponse={json:Response.json.bind(Response)};')
const partnership = moduleUrl('export const getSignedInUser=async()=>({user:globalThis.applicationTest.user});export const sendWidgetReadyEmail=()=>{throw new Error("No onboarding emails")};')
const db = moduleUrl('export const supabaseAdmin={from:(...args)=>globalThis.applicationTest.from(...args),rpc:(...args)=>globalThis.applicationTest.rpc(...args)};')
const welcome = moduleUrl('export const deliverWelcomeEmail=async(id)=>{globalThis.applicationTest.emailCalls.push(id);return {sent:false,queued:true}};')
const replacements = { 'next/server': next, '@/lib/partnership': partnership, '@/lib/supabase-admin': db, '@/lib/partner-features': features, '@/lib/partner-welcome': welcome }
process.env.PARTNER_CONNECT_ENABLED = 'false'
const contract = await load('../lib/manufacturing-contract.ts')
const { TERMS_VERSION } = await import(contract)
const approved = { status:'approved', terms_version:TERMS_VERSION, terms_accepted_at:'2026-10-05', widget_partner_key:'public-widget-key' }
replacements['@/lib/manufacturing-contract'] = contract
replacements['@/lib/partner-api'] = moduleUrl(`
  export const api=async work=>{try{return await work()}catch(e){if(!e.status)throw e;return Response.json({error:e.code},{status:e.status})}}
  export const partnerSession=async()=>({partner:${JSON.stringify(approved)}})
  export const checked=()=>{throw Error('Unexpected query')}, json=req=>req.json(), digest=()=>{throw Error('Unexpected digest')}
`)
replacements['@/lib/prepaid-contract'] = moduleUrl("export const prepaidMode=()=>{throw Error('Unexpected Stripe call')}")
replacements['@/lib/connect-contract'] = await load('../lib/connect-contract.ts',replacements)
replacements['@/lib/connect'] = await load('../lib/connect.ts',replacements)
replacements['@/app/api/partnership/connect/route'] = await load('../app/api/partnership/connect/route.ts',replacements)
const { POST: onboard } = await import(await load('../app/api/stripe/connect/onboard/route.ts', replacements))
const { GET: connectStatus } = await import(await load('../app/api/stripe/connect/status/route.ts', replacements))
const { POST: apply } = await import(await load('../app/api/partnership/apply/route.ts', replacements))
const { POST: retryWelcome } = await import(await load('../app/api/partnership/welcome/route.ts', replacements))
const { partnerWidgetCode } = await import(await load('../lib/widget-access.ts', replacements))

test('only active approved partners with current terms get their public widget key', () => {
  const codeFor = overrides => partnerWidgetCode({ ...approved, ...overrides }, 'https://partners.example', 'https://checkout.example')
  const code = codeFor({})
  assert.ok(code.includes('https://partners.example/partner-widget/widget.js'))
  assert.ok(code.includes('data-partner-key="public-widget-key"'))
  assert.ok(code.includes('data-mode="live"'))
  assert.ok(code.includes('data-checkout-origin="https://checkout.example"'))
  assert.doesNotMatch(code, /partner-share|stripe|tcgp_live_|tcgp_test_/i)
  for (const changes of [{status:'pending'}, {status:'declined'}, {api_blocked_at:'now'}, {access_revoked_at:'now'},
    {widget_partner_key:null}, {terms_version:'outdated'}, {terms_accepted_at:null}]) assert.equal(codeFor(changes), null)
})

test('Connect checks origin and stays disabled without contacting Stripe', async () => {
  const post = headers => onboard(new Request('https://partners.example/api/stripe/connect/onboard',{method:'POST',headers}))
  assert.equal((await post({})).status,403)
  assert.equal((await post({origin:'https://other.example'})).status,403)
  const response = await post({origin:'https://partners.example'})
  assert.equal(response.status,503)
  assert.equal((await response.json()).error,'connect_disabled')
  assert.deepEqual(await (await connectStatus()).json(),{enabled:false})
})

test('signup uses verified identity, grants immediate access and queues a welcome without accepting client approval fields', async () => {
  for (const blocked of [false, true]) {
    let saved
    globalThis.applicationTest = {
      user: { id: 'user1', email: 'shop@example.com', user_metadata: {} },
      emailCalls: [],
      rpc: async (name, params) => { assert.equal(name, 'partner_register'); saved=params; return {data:blocked ? {blocked:true} : {partner:{id:'partner1',status:'approved'}}} },
    }
    const response = await apply(new Request('https://partners.example/api/partnership/apply', {
      method: 'POST', body: JSON.stringify({ businessName: 'Shop', websiteUrl: 'https://shop.example', proposedPercentage: 30, user_id:'forged',email:'forged@example.com',status:'approved',api_blocked_at:null }),
    }))
    assert.equal(response.status, blocked ? 403 : 200)
    assert.deepEqual(saved, {p_user:'user1',p_email:'shop@example.com',p_full_name:null,p_business_name:'Shop',p_website_url:'https://shop.example/',p_audience:null})
    assert.equal(globalThis.applicationTest.emailCalls.length, blocked ? 0 : 1)
    if (!blocked) { const data=await response.json();assert.equal(data.request.status,'approved');assert.equal(data.email.queued,true) }
  }
})

test('signup does not report success or send a welcome for an unconfirmed activation', async () => {
  for (const partner of [{id:'partner1',status:'pending'},{id:'partner1',status:'approved',api_blocked_at:'now'}]) {
    globalThis.applicationTest={user:{id:'user1',email:'shop@example.com'},emailCalls:[],rpc:async()=>({data:{partner}})}
    const result=await apply(new Request('https://partners.example/api/partnership/apply',{method:'POST',body:JSON.stringify({businessName:'Shop',websiteUrl:'https://shop.example'})}))
    assert.equal(result.status,503);assert.equal(globalThis.applicationTest.emailCalls.length,0)
  }
})

test('welcome retry uses only the signed-in partner and refuses blocked accounts or duplicate sends', async () => {
  for (const [partner,status,calls] of [[null,403,0],[{id:'own-partner',status:'pending'},403,0],
    [{id:'own-partner',status:'approved',api_blocked_at:'now'},403,0],
    [{id:'own-partner',status:'approved',welcome_email_sent_at:'now'},200,0],
    [{id:'own-partner',status:'approved'},200,1]]) {
    const filters=[]
    globalThis.applicationTest={user:{id:'own-user'},emailCalls:[],from:table=>{
      assert.equal(table,'partnership_requests')
      const q={select:()=>q,eq:(...args)=>{filters.push(args);return q},maybeSingle:async()=>({data:partner})};return q
    }}
    assert.equal((await retryWelcome()).status,status)
    assert.deepEqual(filters,[['user_id','own-user']]);assert.equal(globalThis.applicationTest.emailCalls.length,calls)
    if(calls)assert.deepEqual(globalThis.applicationTest.emailCalls,['own-partner'])
  }
  globalThis.applicationTest={user:null,emailCalls:[]}
  assert.equal((await retryWelcome()).status,401)
})

const widgetSource = await readFile(new URL('../public/partner-widget/widget.js', import.meta.url), 'utf8')
function browser({ response = { checkout_url: `https://checkout.example/partner-checkout/${'a'.repeat(64)}` }, ok = true } = {}) {
  const calls = [], navigations = []
  const context = {
    URL, AbortController, setTimeout, clearTimeout,
    document: { currentScript: { src: 'https://partners.example/partner-widget/widget.js', dataset: { checkoutDisplay:'redirect', autoButton: 'false', checkoutOrigin: 'https://checkout.example' } }, querySelector: () => null },
    window: { location: { origin: 'https://shop.example', assign: url => navigations.push(url) } },
    fetch: async (url, options) => { calls.push({ url, options }); return { ok, json: async () => response } },
  }
  vm.runInNewContext(widgetSource, context)
  return { calls, navigations, open: context.window.TCGPlaytest.open }
}

test('widget calls only the shop server, deduplicates clicks and redirects to certified checkout', async () => {
  const b = browser()
  const first = b.open(), duplicate = b.open()
  assert.equal(first, duplicate)
  await first
  assert.equal(b.calls.length, 1)
  assert.equal(b.calls[0].url, 'https://shop.example/api/tcgplaytest/cart')
  assert.equal(b.calls[0].options.body, '{}')
  assert.equal(b.calls[0].options.credentials, 'same-origin')
  assert.equal(b.calls[0].options.headers.Authorization, undefined)
  assert.equal(b.navigations.length, 1)
  assert.match(b.navigations[0], /checkout.example\/partner-checkout\//)
})

test('widget rejects foreign cart servers, foreign checkout URLs, missing URLs and shop errors without navigation', async () => {
  let b = browser()
  await assert.rejects(b.open({ cartEndpoint: 'https://untrusted.example/cart' }), /own website/)
  assert.equal(b.calls.length, 0)
  for (const response of [{ checkout_url: `https://untrusted.example/partner-checkout/${'a'.repeat(64)}` }, { checkout_url: 'javascript:alert(1)' }, {}, { checkout_url: 'https://checkout.example/account' }]) {
    b = browser({ response })
    await assert.rejects(b.open())
    assert.equal(b.navigations.length, 0)
  }
  b = browser({ response: { error: { message: 'Accept reproduction rights first' } }, ok: false })
  await assert.rejects(b.open(), /Accept reproduction rights first/)
  assert.equal(b.navigations.length, 0)
})

test('custom checkout callback supports CSRF integration and test checkout without exposing credentials', async () => {
  const b = browser()
  await b.open({ createCart: async () => ({ checkout_url: `https://partners.example/partner-checkout/${'b'.repeat(64)}` }) })
  assert.equal(b.calls.length, 0)
  assert.match(b.navigations[0], /^https:\/\/partners.example\//)
})

