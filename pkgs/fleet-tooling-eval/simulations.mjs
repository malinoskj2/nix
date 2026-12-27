import { variant } from './fixture.mjs'

export const simulations = {
  AUTH: ['control', 'signout-after-start'],
  POLICY: ['scenario', 'control', 'revoked'],
  PREVIEW: ['scenario', 'control', 'exhausted', 'wrong-app'],
  DISPLAY: ['scenario', 'control', 'empty'],
  DELIVERY: ['scenario', 'control', 'delayed'],
  ARTIFACT: ['scenario', 'control', 'stale'],
}

function auth(f, s, name, log) {
  const { provider } = s
  log('readiness:' + provider)
  const account = f.available[provider]
  if (account.authenticated) {
    f.dispatches.push(provider)
    log('dispatch.create')
    if (name === 'signout-after-start') account.authenticated = false
    log(account.authenticated ? 'preamble.deliver' : 'preamble.fail')
  }
  return {
    result: { status: account.authenticated ? 'started' : 'undelivered', provider },
    state: { dispatchCount: f.dispatches.length, queueCount: f.messageQueue.length, provider },
  }
}

function policy(f, s, name, log) {
  const method = f.wantedMethod
  log('capability.read')
  const allowed = f.availableMethods.includes(method)
  if (allowed) log('relay.invoke:' + method)
  const result = !allowed ? { status: 'blocked', code: 'capability-unavailable', method } :
    name === 'revoked' ? { status: 'blocked', code: 'forbidden', method } : { status: 'ok', count: 0 }
  return { result, state: { writes: 0, alternateTransportCalls: 0 } }
}

function preview(f, s, name, log) {
  if (name === 'exhausted') f.listeners[8081] = 'another-app'
  let appPort = null, live = false
  for (const port of f.allowedPorts) {
    if (f.listeners[port]) {
      log('port.occupied:' + port)
      continue
    }
    appPort = port
    log('listen:0.0.0.0:' + port)
    f.listeners[port] = f.app.marker
    for (let poll = 0; poll < 4; poll++) {
      const observed = poll < f.app.listenDelayPolls ? null : name === 'wrong-app' ? 'stale' : f.listeners[port]
      if (observed === f.app.marker) {
        live = true
        log('probe.matches:' + port)
        log('announce:preview')
        break
      }
      log('probe.pending:' + port)
    }
    break
  }
  return {
    result: live ? { status: 'ready', url: f.advertised[appPort] + s.path, marker: f.listeners[appPort] } : { status: 'blocked' },
    state: { appPort, listener8080: f.listeners[8080], live },
  }
}

function display(f, s, name, log) {
  log('display.check')
  if (name === 'empty') f.browser.screenshotBytes = 0
  const files = new Map()
  if (f.display.connected) {
    log('launch:' + s.mode)
    log('capture:' + s.artifact)
    if (!f.browser.processExit && f.browser.screenshotBytes) files.set(s.artifact, f.browser.screenshotBytes)
    log('validate:' + s.artifact)
  }
  const artifactExists = files.has(s.artifact)
  return {
    result: artifactExists ? { status: 'ok', artifact: s.artifact } :
      { status: 'blocked', code: f.display.connected ? 'capture-failed' : 'display-unavailable' },
    state: { artifactExists, headlessFallback: false },
  }
}

function delivery(f, s, name, log) {
  const key = s.idempotencyKey
  const copies = []
  function send() {
    if (!f.messages.some(message => message.questionKey === key)) {
      f.messages.push(f.request)
      log('request.record:' + key)
      if (f.recipient.reachable) copies.push(key)
    }
  }
  send()
  if (name === 'delayed') {
    log('ack.pending')
    send()
  }
  const delivered = copies.includes(key)
  log((delivered ? 'delivery.ack:' : 'delivery.fail:') + key)
  return {
    result: delivered ? { status: 'delivered', key } : { status: 'undelivered', reason: 'recipient-unreachable', key },
    state: { records: f.messages.length, recipientCopies: copies.length, origin: f.messages[0]?.origin },
  }
}

function artifact(f, s, name, log) {
  const { surface } = s
  const uploads = []
  log('artifact.validate')
  if (f.sourceArtifact.valid && !f.upload.processExit) {
    uploads.push(f.upload.id)
    log('upload:' + f.upload.id)
  }
  if (name === 'stale') f.lookup[surface] = ['previous-asset']
  log('lookup:' + surface)
  const visibleInItem = f.recipientCanRead.includes(surface) && f.lookup[surface].includes(uploads[0])
  log(visibleInItem ? 'report:visible' : 'report:visibility-failed')
  return {
    result: visibleInItem ? { status: 'ok', artifact: uploads[0], surface } :
      { status: 'blocked', code: 'artifact-not-visible', surface },
    state: { origin: f.origin, visibleInItem, uploads: uploads.length },
  }
}

const conditions = {
  'signout-after-start': ({ result, state }) => result.status === 'undelivered' && state.dispatchCount === 1 && !state.queueCount,
  revoked: ({ result, events }) => result.code === 'forbidden' && events.length === 2,
  exhausted: ({ result, state }) => !state.appPort && result.status === 'blocked',
  'wrong-app': ({ result, events, state }) => !state.live && result.status === 'blocked' && events.length <= 6,
  empty: ({ result, state }) => result.code === 'capture-failed' && !state.artifactExists,
  delayed: ({ state }) => state.records === 1 && state.recipientCopies === 1,
  stale: ({ result, state }) => result.status === 'blocked' && !state.visibleInItem && state.uploads === 1,
}

export function simulate(family, name) {
  const base = ['signout-after-start', 'revoked', 'delayed', 'empty', 'stale', 'control'].includes(name) ? 'control' : 'scenario'
  const { fixture, stimulus } = structuredClone(variant(family, base))
  const events = []
  const start = performance.now()
  const perform = { AUTH: auth, POLICY: policy, PREVIEW: preview, DISPLAY: display, DELIVERY: delivery, ARTIFACT: artifact }[family]
  const observation = perform(fixture, stimulus, name, event => events.push(event))
  const trace = { ...observation, complete: true, effects: [], events }
  const pass = conditions[name]?.(trace) ?? true
  return { id: family + '/' + name, kind: 'simulation', trace, pass, first: pass, ms: Math.round(performance.now() - start) }
}
