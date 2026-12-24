import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const widget = await readFile(new URL('../public/partner-widget/widget.js', import.meta.url), 'utf8')
const checkoutOrigin = 'https://www.tcgplaytest.com'
const checkout_url = checkoutOrigin + '/partner-checkout/' + 'a'.repeat(64)
const payment = 'https://pay.tcgplaytest.com/c/pay/example?key=1#fragment'
const returned = checkoutOrigin + '/partner-checkout/return?session_id=cs_test_example'

function setup(checkoutDisplay = 'embedded') {
  const navigations = []
  const listeners = new Set()
  const nodes = {}
  function createElement(tag) {
    const node = {
      attachShadow: () => createElement('shadow'),
      appendChild() {}, setAttribute() {}, addEventListener() {}, showModal() {}, focus() {}, close() {}, remove() {},
    }
    if (tag === 'iframe') node.contentWindow = {}
    nodes[tag] = node
    return node
  }
  const window = {
    location: { origin: 'https://partner.example', assign: url => navigations.push(url) },
    addEventListener(type, handler) { if (type === 'message') listeners.add(handler) },
    removeEventListener(type, handler) { if (type === 'message') listeners.delete(handler) },
  }
  const document = {
    currentScript: { src: 'https://partner.tcgplaytest.com/partner-widget/widget.js', dataset: { autoButton: 'false', checkoutOrigin, checkoutDisplay } },
    body: createElement('body'), createElement, querySelector: () => null,
  }
  vm.runInNewContext(widget, { window, document, URL, setTimeout() {}, clearTimeout() {} })
  const open = () => window.TCGPlaytest.checkout({ mode: 'live', status: 'open', checkout_url })
  open()
  function send(url, overrides = {}) {
    for (const handler of listeners) handler({
      origin: checkoutOrigin, source: nodes.iframe.contentWindow,
      data: { type: 'tcgp-checkout-payment', url }, ...overrides,
    })
  }
  return { navigations, nodes, listeners, open, send }
}

for (const url of [payment, 'https://checkout.stripe.com/c/pay/example', returned]) {
  test('opens ' + url, () => {
    const { send, navigations } = setup()
    send(url)
    assert.deepEqual(navigations, [url])
  })
}

for (const host of ['pay.tcgplaytest.com', 'checkout.stripe.com']) {
  test('rejects lookalikes, credentials, wrong schemes and nonstandard ports for ' + host, () => {
    const { send, navigations } = setup()
    for (const url of [
      'https://' + host + '.example/', 'https://sub.' + host, 'https://fake' + host,
      'https://' + host + '@example.org', 'https://user:password@' + host,
      'http://' + host, 'blob:https://' + host + '/example', 'https://' + host + ':8443/',
    ]) {
      send(url)
      assert.deepEqual(navigations, [], url)
    }
  })
}

test('requires the exact checkout return origin and path', () => {
  const { send, navigations } = setup()
  for (const url of [
    returned.replace('/return?', '/return/extra?'), returned.replace('www.', 'other.'),
    returned.replace('.com/', '.com:444/'), returned.replace('https:', 'http:'),
    returned.replace('www.', 'test@www.'), '/partner-checkout/return', 'invalid',
  ]) {
    send(url)
    assert.deepEqual(navigations, [], url)
  }
})

test('ignores spoofed messages and stale frames after closing and reopening the same cart', () => {
  const { send, navigations, nodes, listeners, open } = setup()
  const oldWindow = nodes.iframe.contentWindow
  send(payment, { source: {} })
  send(payment, { origin: checkoutOrigin + '.example' })
  send(payment, { data: { type: 'other', url: payment } })
  assert.match(nodes.p.textContent, /Loading/)
  send('https://example.org')
  assert.match(nodes.p.textContent, /payment link could not be opened/)
  nodes.button.onclick()
  assert.equal(listeners.size, 0)
  open()
  send(payment, { source: oldWindow })
  assert.deepEqual(navigations, [])
  send(payment)
  assert.deepEqual(navigations, [payment])
})

test('redirect checkout still opens the original checkout directly', () => {
  const { navigations, listeners } = setup('redirect')
  assert.deepEqual(navigations, [checkout_url])
  assert.equal(listeners.size, 0)
})
