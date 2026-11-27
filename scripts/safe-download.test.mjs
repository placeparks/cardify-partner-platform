import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {EventEmitter} from 'node:events'
import ts from 'typescript'
const moduleUrl=s=>'data:text/javascript;base64,'+Buffer.from(s).toString('base64')
const compile=async path=>ts.transpileModule(await readFile(new URL('../'+path,import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText
const contract=moduleUrl(await compile('lib/manufacturing-contract.ts'))
const dns=moduleUrl('export const lookup=(...args)=>globalThis.__download.lookup(...args)')
const https=moduleUrl('export const request=(...args)=>globalThis.__download.request(...args)')
const {safeRequest}=await import(moduleUrl((await compile('lib/safe-download.ts')).replace('node:dns/promises',dns).replace('node:https',https).replace('@/lib/manufacturing-contract',contract)))
function fixture(responses,ip='208.80.154.240'){
 const seen=[];globalThis.__download={lookup:async()=>[{address:ip,family:4}],request(url,options,callback){seen.push({url,options});const req=new EventEmitter();req.destroy=error=>{req.emit('error',error);req.emit('close')};req.end=()=>queueMicrotask(()=>{const row=responses.shift();const res=new EventEmitter();res.statusCode=row.status||200;res.headers=row.headers||{};res.destroy=()=>req.emit('close');callback(res);if(![301,302,307,308].includes(res.statusCode)){for(const bytes of row.chunks||[])res.emit('data',bytes);res.emit('end');req.emit('close')}});return req}};return seen
}
test('identified bot header follows safe image redirects and preserves caller headers',async()=>{
 const seen=fixture([{status:302,headers:{location:'https://upload.wikimedia.org/image.png'}},{headers:{'content-type':'image/png'},chunks:[Buffer.from('png')]}])
 const result=await safeRequest('https://commons.wikimedia.org/image',{maxRedirects:3,headers:{Accept:'image/png'}})
 assert.equal(result.status,200);assert.equal(result.bytes.toString(),'png');assert.equal(seen.length,2)
 for(const r of seen){assert.match(r.options.headers['User-Agent'],/^TCGPlaytestBot\/1\.0 \(\+https:\/\/www.tcgplaytest.com\)$/);assert.equal(r.options.headers.Accept,'image/png');assert.equal(typeof r.options.lookup,'function')}
})
test('private DNS and redirects remain blocked',async()=>{
 const seen=fixture([], '127.0.0.1');await assert.rejects(safeRequest('https://attacker.example/img'),e=>e.code==='image_url_unsafe');assert.equal(seen.length,0)
 fixture([{status:302,headers:{location:'http://localhost/file'}}]);await assert.rejects(safeRequest('https://example.org/img',{maxRedirects:3}),e=>e.code==='image_url_unsafe')
})
test('streamed bytes are bounded even without Content-Length',async()=>{
 fixture([{chunks:[Buffer.alloc(6),Buffer.alloc(5)]}]);await assert.rejects(safeRequest('https://example.org/img',{maxBytes:10}),e=>e.code==='image_too_large')
})
