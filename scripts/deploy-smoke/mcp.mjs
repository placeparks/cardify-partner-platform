import assert from 'node:assert/strict'

export const expectedTools = ['get_card_printing_options', 'quote_card_order', 'create_card_artwork_upload', 'prepare_card_order', 'get_card_order_preparation']
// These are protocol/CORS fixtures, not claims of tests inside each provider's app.
export const defaultBrowserOrigins = ['https://chatgpt.com', 'https://claude.ai', 'https://gemini.google.com', 'https://independent-mcp-client.example', 'http://localhost:6274']

export async function checkMcpOriginPolicy(endpoint, origins = defaultBrowserOrigins, fetcher = fetch) {
  const results = []
  for (const origin of [...origins, 'null', 'https://invalid.example/path', 'https://one.example https://two.example']) {
    const valid = origins.includes(origin)
    const response = await fetcher(endpoint, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,mcp-protocol-version,mcp-session-id' }, redirect: 'manual', signal: AbortSignal.timeout(30000) })
    assert.equal(response.status, valid ? 204 : 403, 'Unexpected preflight status for ' + origin)
    assert.equal(response.headers.get('access-control-allow-origin'), valid ? origin : null)
    assert.equal(response.headers.get('access-control-allow-credentials'), null, 'Public MCP must not enable credentialed browser access')
    if (valid) {
      const methods = (response.headers.get('access-control-allow-methods') || '').toUpperCase().split(',').map(s => s.trim())
      assert.ok(methods.includes('POST'))
      const headers = (response.headers.get('access-control-allow-headers') || '').toLowerCase().split(',').map(s => s.trim())
      for (const name of ['content-type', 'mcp-protocol-version', 'mcp-session-id']) assert.ok(headers.includes(name), 'Missing permitted MCP header: ' + name)
    }
    results.push({ origin, status: response.status, allow_origin: response.headers.get('access-control-allow-origin') })
  }
  return results
}

export function rpcBody(text, contentType) {
  if (!contentType?.includes('text/event-stream')) return JSON.parse(text)
  const messages = text.split(/\r?\n\r?\n/).flatMap(block => {
    const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    return data ? [JSON.parse(data)] : []
  })
  const response = messages.find(message => message.id !== undefined)
  assert.ok(response, 'SSE response did not contain a JSON-RPC response')
  return response
}

// Read-only: no tools/call, artwork uploads, carts, payment or fulfillment.
export async function checkMcp(endpoint, { fetcher = fetch, origin, observe = () => {} } = {}) {
  const url = new URL(endpoint)
  assert.ok(['/api/mcp', '/api/mcp/v1'].includes(url.pathname), 'Use a public MCP endpoint')
  assert.equal(url.protocol, 'https:')
  let session, protocol
  async function post(message, expectedStatus) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      ...(origin ? { Origin: origin } : {}), ...(session ? { 'Mcp-Session-Id': session } : {}),
      ...(protocol ? { 'MCP-Protocol-Version': protocol } : {}) }
    const response = await fetcher(url, { method: 'POST', headers, body: JSON.stringify(message), redirect: 'manual', signal: AbortSignal.timeout(30000) })
    const text = await response.text()
    observe({ step: message.method, status: response.status, request_id: response.headers.get('x-vercel-id'),
      diagnostic_id: response.headers.get('x-tcgp-mcp-request-id'), session_header_present: response.headers.has('mcp-session-id') })
    assert.equal(response.status, expectedStatus, `${message.method}: HTTP ${response.status}; ${text.slice(0, 160)}`)
    if (origin) assert.equal(response.headers.get('access-control-allow-origin'), origin, 'MCP response is missing the permitted browser Origin header')
    if (response.headers.has('mcp-session-id')) session = response.headers.get('mcp-session-id')
    if (message.id === undefined) { assert.equal(text.trim(), '', 'Notification must have an empty response'); return }
    const body = rpcBody(text, response.headers.get('content-type'))
    assert.equal(body.id, message.id, 'Wrong JSON-RPC response id')
    assert.equal(body.jsonrpc, '2.0')
    assert.ok(!body.error, `JSON-RPC error: ${JSON.stringify(body.error)}`)
    return body.result
  }
  const initialized = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'tcgp-deploy-smoke', version: '1.0.0' },
  } }, 200)
  protocol = initialized.protocolVersion
  assert.ok(['2025-11-25', '2025-06-18', '2025-03-26'].includes(protocol), 'Unsupported negotiated MCP protocol')
  assert.equal(initialized.serverInfo?.name, 'tcgplaytest-card-ordering')
  assert.ok(initialized.capabilities?.tools, 'Missing tools capability')
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, 202)
  const allTools = []
  let cursor
  const cursors = new Set()
  do {
    const listed = await post({ jsonrpc: '2.0', id: 2 + cursors.size, method: 'tools/list', params: cursor ? { cursor } : {} }, 200)
    assert.ok(Array.isArray(listed.tools), 'Missing tools array')
    allTools.push(...listed.tools)
    cursor = listed.nextCursor
    if (cursor) { assert.ok(!cursors.has(cursor) && cursors.size < 10, 'Invalid tool pagination'); cursors.add(cursor) }
  } while (cursor)
  for (const name of expectedTools) assert.ok(allTools.some(tool => tool.name === name && tool.inputSchema?.type === 'object'), `Missing tool/schema: ${name}`)
  assert.deepEqual(allTools.map(tool => tool.name).sort(), [...expectedTools].sort(), 'Unexpected public tool surface')
  return { endpoint: url.href, protocol, server: initialized.serverInfo, session: session ? 'issued and forwarded (value redacted)' : 'none issued; stateless flow', tools: allTools.map(tool => tool.name) }
}
