import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'

const load = (path, changes = {}) => {
  let src = readFileSync(new URL('../'+path+'.ts', import.meta.url), 'utf8')
  for (const [name,url] of Object.entries(changes)) src = src.replaceAll(name,url)
  return 'data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(src)).toString('base64')
}
const pricing = load('utils/mcpPricing',{'./shippingPricing':load('utils/shippingPricing')})
export const receiptModule = contract => load('lib/mcp-receipt',{
  '../utils/mcpPricing':pricing,
  './manufacturing-contract':contract,
})
