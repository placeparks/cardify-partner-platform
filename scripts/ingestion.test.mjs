import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import sharp from 'sharp'
import { createHash } from 'node:crypto'
import ts from 'typescript'

const moduleUrl = text => `data:text/javascript;base64,${Buffer.from(text).toString('base64')}`
async function load(path, replacements = {}) {
  let js = ts.transpileModule(await readFile(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText
  for (const [from, to] of Object.entries(replacements)) js = js.replaceAll(`"${from}"`, JSON.stringify(to)).replaceAll(`'${from}'`, JSON.stringify(to))
  return moduleUrl(js)
}
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const png = await sharp({create:{width:630,height:880,channels:3,background:'#204080'}}).png().toBuffer()
const source = 'https://art.example/front.png'
const replacements = {
  sharp: import.meta.resolve('sharp'),
  '@/lib/manufacturing-contract': await load('../lib/manufacturing-contract.ts'),
  '@/lib/partner-api': moduleUrl(`
    import {createHash} from 'node:crypto'
    export const checked=r=>{if(r.error)throw r.error;return r.data}
    export const digest=b=>createHash('sha256').update(b).digest('hex')
  `),
  '@/lib/supabase-admin': moduleUrl(`
    export const supabaseAdmin={
      rpc:(...args)=>globalThis.ingestionFixture.rpc(...args),
      from:(...args)=>globalThis.ingestionFixture.from(...args),
      storage:{from:bucket=>globalThis.ingestionFixture.storage(bucket)}
    }
  `),
  '@/lib/safe-download': moduleUrl('export const safeRequest=(...args)=>globalThis.ingestionFixture.download(...args)'),
}
replacements['@/lib/print-bleed'] = await load('../lib/print-bleed.ts', replacements)
const { validateQueuedArtwork } = await import(await load('../lib/ingest-artwork.ts', replacements))

async function validate({claimed=true, bytes=png, stale=false, blocked=false, conflict=false}={}) {
  const jobs = claimed ? [{id:'job1',cart_id:'cart1',source_url:source,lease_token:'lease1',attempts:1}] : []
  const state = { downloads:[], uploads:[], reservations:[], finished:[] }
  globalThis.ingestionFixture = {
    rpc(name, args) {
      if (name === 'partner_claim_cart_validation') {
        assert.deepEqual(args,{p_cart:'cart1'})
        return {data:jobs.splice(0,1)}
      }
      assert.equal(args.p_job,'job1')
      assert.equal(args.p_lease,'lease1')
      if (name === 'partner_finish_validation') state.finished.push(args.p_error)
      else if (name === 'partner_reserve_validation' || name === 'partner_reserve_print_artwork') {
        state.reservations.push([name,args.p_hash])
        if (stale) return {data:false}
      } else assert.equal(name,'partner_record_artwork_quality')
      return {data:true}
    },
    from(table) {
      assert.equal(table,'partner_content_blocks')
      return {select:()=>({eq:(_,sha256)=>({data:blocked ? [{sha256}] : []})})}
    },
    storage(bucket) {
      assert.equal(bucket,'partner-artwork')
      return {
        upload(path,data,options) {
          state.uploads.push({path,data,options})
          return conflict ? {error:new Error('Already exists')} : {data:{path}}
        },
        download() { return {data:new Blob(['unrelated bytes'])} },
      }
    },
    download(url) {
      state.downloads.push(url)
      return {status:200,bytes}
    },
  }
  state.result = await validateQueuedArtwork(Date.now()+40000,'cart1')
  return state
}

test('no validation lease means no artwork download or storage', async () => {
  const state = await validate({claimed:false})
  assert.deepEqual(state.result,{checked:0,failures:0})
  assert.deepEqual(state.downloads,[])
  assert.deepEqual(state.uploads,[])
})

test('one lease validates the original bytes once and stores immutable source and print artwork', async () => {
  const state = await validate()
  assert.deepEqual(state.finished,[null])
  assert.deepEqual(state.result,{checked:1,failures:0})
  assert.deepEqual(state.downloads,[source])
  assert.equal(state.uploads.length,2)
  const [original,print] = state.uploads
  assert.ok(original.data.equals(png))
  assert.notEqual(hash(print.data),hash(png))
  assert.deepEqual(state.reservations,[['partner_reserve_validation',hash(png)],['partner_reserve_print_artwork',hash(print.data)]])
  for (const {path,data,options} of state.uploads) {
    assert.equal(path,'carts/cart1/'+hash(data))
    assert.equal(options.upsert,false)
  }
})

test('lost reservation prevents uploads or finalizing another worker’s lease', async () => {
  const state = await validate({stale:true})
  assert.deepEqual(state.reservations,[['partner_reserve_validation',hash(png)]])
  assert.deepEqual(state.uploads,[])
  assert.deepEqual(state.finished,[])
})

test('invalid or blocked artwork fails without storing anything', async () => {
  for (const [options,error] of [[{bytes:Buffer.from('invalid')},'image_invalid'], [{blocked:true},'content_blocked']]) {
    const state = await validate(options)
    assert.deepEqual(state.finished,[error])
    assert.deepEqual(state.uploads,[])
    assert.equal(state.result.failures,1)
  }
})

test('an existing object with a different hash cannot replace the source', async () => {
  const state = await validate({conflict:true})
  assert.deepEqual(state.finished,['validation_unavailable'])
  assert.equal(state.uploads.length,1)
  assert.equal(state.uploads[0].options.upsert,false)
  assert.equal(state.result.failures,1)
})
