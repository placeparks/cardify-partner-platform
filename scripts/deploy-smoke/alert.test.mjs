import test from 'node:test'
import assert from 'node:assert/strict'
import { smokeAlertRequest, sendSmokeAlert } from './alert.mjs'

test('Discord uses content, disables mentions and waits for confirmed delivery', () => {
  const result = smokeAlertRequest('https://discord.com/api/webhooks/123456/fixture-token', '@everyone check failed')
  assert.equal(result.url.searchParams.get('wait'), 'true')
  assert.deepEqual(result.body, { content: '@everyone check failed', allowed_mentions: { parse: [] } })
  assert.equal(smokeAlertRequest(result.url.href, 'x'.repeat(3000)).body.content.length, 2000)
})
test('Slack-compatible receivers retain the text format', () => {
  assert.deepEqual(smokeAlertRequest('https://example.test/alerts', 'check failed').body, { text: 'check failed' })
})
test('missing, insecure and malformed destinations fail without exposing the URL', () => {
  for (const address of ['', 'http://example.test/secret', 'https://discord.com/not-a-webhook', 'https://user:secret@example.test/']) {
    assert.throws(() => smokeAlertRequest(address, 'failure'), error => !error.message.includes('secret'))
  }
})
test('delivery success is acknowledged and redirects are not followed', async () => {
  await sendSmokeAlert('https://discord.com/api/webhooks/123456/fixture-token', 'failed', async (url, options) => {
    assert.equal(url.searchParams.get('wait'), 'true'); assert.equal(options.redirect, 'error')
    assert.equal(JSON.parse(options.body).content, 'failed')
    return { ok: true, status: 200 }
  })
})
test('delivery failures remain failures and never expose webhook credentials', async () => {
  await assert.rejects(sendSmokeAlert('https://example.test/secret-token', 'failed', async () => ({ ok: false, status: 400 })), /HTTP 400/)
  await assert.rejects(sendSmokeAlert('https://example.test/secret-token', 'failed', async () => { throw Error('secret-token') }), /could not be confirmed/)
})
