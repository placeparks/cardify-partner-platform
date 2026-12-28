import { pathToFileURL } from 'node:url'

export function smokeAlertRequest(address, message) {
  if (!address) throw new Error('SMOKE_ALERT_WEBHOOK_URL is not configured')
  let url
  try { url = new URL(address) } catch { throw new Error('Alert destination is not a valid URL') }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Alert destination must use HTTPS without URL credentials')
  const discord = ['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com'].includes(url.hostname)
  if (discord) {
    if (!/^\/api(?:\/v\d+)?\/webhooks\/\d+\/[^/]+\/?$/.test(url.pathname)) throw new Error('Use a Discord incoming webhook URL')
    url.searchParams.set('wait', 'true')
  }
  return { url, body: discord
    ? { content: String(message).slice(0, 2000), allowed_mentions: { parse: [] } }
    : { text: String(message) } }
}

export async function sendSmokeAlert(address, message, request = fetch) {
  const { url, body } = smokeAlertRequest(address, message)
  let response
  try {
    response = await request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(15000) })
  } catch {
    // Webhook URLs contain credentials; do not log request errors or the URL.
    throw new Error('Failure alert delivery could not be confirmed')
  }
  if (!response.ok) throw new Error(`Failure alert delivery was not acknowledged (HTTP ${response.status})`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const run = `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY || ''}/actions/runs/${process.env.GITHUB_RUN_ID || ''}`
  try {
    await sendSmokeAlert(process.env.SMOKE_ALERT_WEBHOOK_URL,
      `TCGPlaytest deployment readiness FAILED. Review the failed check before further rollout.\n${run}\nThis can indicate missing test configuration; it does not by itself confirm a checkout outage.`)
    console.log('Failure alert delivery acknowledged.')
  } catch (error) {
    console.error('::error::' + error.message)
    process.exitCode = 1
  }
}
