import assert from 'node:assert/strict'
import { checkMcp } from './mcp.mjs'

// Production-only, public requests. No tools/call, secrets, carts, payments or uploads.
const primary = process.argv[2]
assert.ok(['commerce','partner'].includes(primary))
for (const [app, host] of [['commerce','www.tcgplaytest.com'], ['partner','partner.tcgplaytest.com']]) {
  const response = await fetch('https://' + host + '/api/build-info', {
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15000),
  })
  assert.equal(response.status, 200, app + ' build identity')
  const info = await response.json()
  assert.equal(info.app, app)
  assert.match(info.commit, /^[0-9a-f]{40}$/)
  assert.ok(info.deployment_id)
  if (app === primary && process.env.DEPLOY_SHA) assert.equal(info.commit, process.env.DEPLOY_SHA, 'Production alias commit mismatch')
  console.log(app, info.commit.slice(0, 10))
}
for (const path of ['/api/mcp', '/api/mcp/v1']) {
  const { protocol, server, tools } = await checkMcp('https://www.tcgplaytest.com' + path)
  assert.equal(protocol, '2025-11-25')
  console.log(path, protocol, server.version, tools.length, 'tools')
}
