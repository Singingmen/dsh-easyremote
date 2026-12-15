/**
 * Offline self-test for the dsh-easyremote Host half (v0.2).
 * Run: node packages/dsh-easyremote/_selftest.mjs
 *
 * - Uses a temp DSH_EASYREMOTE_HOME so the real port/address state is untouched.
 * - Binds 127.0.0.1 with OS-assigned HTTP + HTTPS ports.
 * - A mock DSH listener applies the same Host/Origin/sec-fetch-site fence and
 *   records the rewritten (stable) authority it receives.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import os from 'node:os'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { X509Certificate } from 'node:crypto'

const dataHome = mkdtempSync(join(tmpdir(), 'er-selftest-'))
process.env.DSH_EASYREMOTE_HOME = dataHome

const mod = await import('./lib/index.js')
const {
  apply, normalizeConfig, findEasyTierAddress, listIpv4Candidates, readState,
  rewriteRequestHeaders, rewriteRawRequest, rewriteSetCookie, rewriteLocation,
  hostHeaderMatches, originMatchesPublic, canListen, freePort, STABLE_AUTHORITY,
} = mod

let passed = 0
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// --- pure helpers ----------------------------------------------------------
{
  assert.deepEqual(normalizeConfig(undefined), {
    enabled: true, tls: true, optimize: true, interfacePrefix: 'et_', address: null, httpPort: null, httpsPort: null,
  })
  assert.equal(normalizeConfig({ port: 4000 }).httpPort, 4000)
  assert.equal(normalizeConfig({ httpPort: 4001 }).httpPort, 4001)
  assert.equal(normalizeConfig({ httpsPort: 0 }).httpsPort, 0)
  assert.equal(normalizeConfig({ tls: false }).tls, false)
  assert.throws(() => normalizeConfig({ address: 'not-an-ip' }), /IPv4 literal/)
  passed++
}
{
  const ifaces = {
    WLAN: [{ family: 'IPv4', address: '10.0.0.5', internal: false }],
    et_1: [
      { family: 'IPv6', address: 'fe80::1', internal: false },
      { family: 'IPv4', address: '192.0.2.10', internal: false },
    ],
  }
  assert.deepEqual(findEasyTierAddress(ifaces, 'et_'), { name: 'et_1', address: '192.0.2.10' })
  assert.equal(findEasyTierAddress({ WLAN: ifaces.WLAN }, 'et_'), null)
  const list = listIpv4Candidates({ lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }], et_1: ifaces.et_1 })
  assert.equal(list.length, 2)
  assert.equal(list.find((x) => x.address === '192.0.2.10').name, 'et_1')
  passed++
}
{
  assert.equal(STABLE_AUTHORITY.host, '127.0.0.1')
  assert.equal(STABLE_AUTHORITY.origin, 'http://127.0.0.1')
  const out = rewriteRequestHeaders({
    host: '192.0.2.10:57380', origin: 'https://192.0.2.10:57382',
    referer: 'https://192.0.2.10:57382/sessions/1?x=1', cookie: 'a=b', connection: 'keep-alive',
  }, STABLE_AUTHORITY)
  assert.equal(out.host, '127.0.0.1')
  assert.equal(out.origin, 'http://127.0.0.1')
  assert.equal(out.referer, 'http://127.0.0.1/sessions/1?x=1')
  assert.equal(out.cookie, 'a=b')
  assert.equal(out.connection, undefined)
  passed++
}
{
  const pairs = rewriteRawRequest(['Host', '192.0.2.10:57382', 'Origin', 'https://192.0.2.10:57382',
    'Sec-WebSocket-Protocol', 'a', 'Sec-WebSocket-Protocol', 'b'], STABLE_AUTHORITY)
  assert.deepEqual(pairs.slice(0, 2), [['Host', '127.0.0.1'], ['Origin', 'http://127.0.0.1']])
  assert.deepEqual(pairs.slice(2), [['Sec-WebSocket-Protocol', 'a'], ['Sec-WebSocket-Protocol', 'b']])
  passed++
}
{
  assert.equal(rewriteSetCookie('sid=abc; Path=/; HttpOnly; Domain=127.0.0.1'), 'sid=abc; Path=/; HttpOnly')
  const up = { origin: 'http://127.0.0.1:62452' }
  assert.equal(rewriteLocation('http://127.0.0.1:62452/auth/x?y=1', up, 'https://192.0.2.10:57382'),
    'https://192.0.2.10:57382/auth/x?y=1')
  passed++
}
{
  assert.equal(hostHeaderMatches('192.0.2.10:57380', '192.0.2.10', 57380, 'http'), true)
  assert.equal(hostHeaderMatches('192.0.2.10:57382', '192.0.2.10', 57382, 'https'), true)
  assert.equal(hostHeaderMatches('192.0.2.10', '192.0.2.10', 443, 'https'), true)
  assert.equal(hostHeaderMatches('evil.example:57380', '192.0.2.10', 57380, 'http'), false)
  assert.equal(originMatchesPublic('https://192.0.2.10:57382', '192.0.2.10', 57382, 'https'), true)
  assert.equal(originMatchesPublic('http://192.0.2.10:57382', '192.0.2.10', 57382, 'https'), false)
  assert.equal(originMatchesPublic('https://evil.example', '192.0.2.10', 57382, 'https'), false)
  passed++
}
{
  const dir = mkdtempSync(join(tmpdir(), 'er-state-'))
  assert.deepEqual(readState(join(dir, 'missing.json')), { version: 1, address: null, httpPort: null, httpsPort: null })
  const ok = await canListen('127.0.0.1', 0)
  assert.equal(ok, true, 'port 0 always binds')
  const p = await freePort('127.0.0.1')
  assert.ok(p > 0)
  passed++
}

// --- mock DSH upstream -----------------------------------------------------
function startUpstream() {
  let origin = ''
  const upstream = http.createServer((req, res) => {
    const hostOk = req.headers.host === STABLE_AUTHORITY.host
    const originOk = req.headers.origin === undefined || req.headers.origin === STABLE_AUTHORITY.origin
    const notCrossSite = req.headers['sec-fetch-site'] !== 'cross-site'
    if (!hostOk || !originOk || !notCrossSite) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'fence', host: req.headers.host, origin: req.headers.origin }))
      return
    }
    if (req.url === '/redirect') {
      res.writeHead(303, {
        location: origin + '/after',
        'set-cookie': 'sid=abc; Path=/; HttpOnly; Domain=127.0.0.1',
      })
      res.end()
      return
    }
    if (req.url === '/cookie') {
      res.writeHead(200, { 'set-cookie': ['a=1; Path=/; Domain=127.0.0.1; HttpOnly', 'b=2; Path=/'] })
      res.end('ok')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      url: req.url, host: req.headers.host, origin: req.headers.origin, referer: req.headers.referer,
    }))
  })
  upstream.on('upgrade', (req, socket) => {
    const good = req.headers.host === STABLE_AUTHORITY.host && req.headers.origin === STABLE_AUTHORITY.origin
    socket.write([
      'HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
      'x-seen-host: ' + req.headers.host, 'x-seen-origin: ' + req.headers.origin,
      'x-seen-path: ' + req.url, 'x-fence: ' + (good ? 'ok' : 'bad'), '', '',
    ].join('\r\n'))
    socket.on('data', (chunk) => socket.write(chunk))
  })
  return new Promise((resolve) => {
    upstream.listen(0, '127.0.0.1', () => {
      const port = upstream.address().port
      origin = 'http://127.0.0.1:' + port
      resolve({ server: upstream, origin })
    })
  })
}

const up1 = await startUpstream()
let currentOrigin = up1.origin

function makeCtx() {
  const routes = new Map()
  const cleanups = []
  const logs = []
  const logger = Object.assign(() => logger, {
    info: (m) => logs.push(m), warn: (m) => logs.push('WARN ' + m), error: (m) => logs.push('ERROR ' + m),
  })
  const ctx = {
    webServer: {
      getOrigin: () => currentOrigin,
      register(route) { routes.set(route.path, route); return () => { routes.delete(route.path) } },
    },
    logger,
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose) },
    emit(_target, event, base, entries) {
      if (event !== 'webserver/entry-url') return
      const u = new URL(base)
      u.searchParams.set('token', 'test-token-value')
      entries.push({ label: 'dsh web', url: u.href, open: true })
    },
  }
  return { ctx, routes, cleanups, logs }
}

function callStatus(routes) {
  return new Promise((resolve, reject) => {
    const route = routes.get('/easyremote/api/status')
    if (!route) return reject(new Error('no status route'))
    let body = ''
    const res = { writeHead() {}, end(chunk) { if (chunk) body += chunk; resolve(JSON.parse(body)) } }
    try { route.handler({ method: 'GET', headers: {} }, res) } catch (error) { reject(error) }
  })
}

function callConfig(routes, payload) {
  return new Promise((resolve, reject) => {
    const route = routes.get('/easyremote/api/config')
    if (!route) return reject(new Error('no config route'))
    const req = Readable.from([Buffer.from(JSON.stringify(payload))])
    req.method = 'POST'
    req.headers = { 'content-type': 'application/json' }
    let status = 0
    let body = ''
    const res = {
      writeHead(code) { status = code },
      end(chunk) { if (chunk) body += chunk; finish() },
    }
    const finish = () => {
      try { resolve({ status, body: JSON.parse(body) }) } catch (error) { reject(error) }
    }
    Promise.resolve(route.handler(req, res)).then(() => { if (status !== 0 && body !== '') finish() }, reject)
  })
}

function callApi(routes, path, method = 'GET', payload) {
  return new Promise((resolve, reject) => {
    const route = routes.get(path)
    if (!route) return reject(new Error('no route ' + path))
    let req
    if (method === 'POST') {
      req = Readable.from([Buffer.from(JSON.stringify(payload ?? {}))])
      req.headers = { 'content-type': 'application/json' }
    } else {
      req = Readable.from([])
      req.headers = {}
    }
    req.method = method
    let status = 0
    let body = ''
    let done = false
    const finish = () => {
      if (done) return
      done = true
      let parsed = null
      try { parsed = body === '' ? null : JSON.parse(body) } catch { /* keep null */ }
      resolve({ status, body: parsed, text: body })
    }
    const res = { writeHead(code) { status = code }, end(chunk) { if (chunk) body += chunk; finish() } }
    Promise.resolve(route.handler(req, res)).then(() => { if (body !== '' || status !== 0) finish() }, reject)
  })
}

const first = makeCtx()
apply(first.ctx, { address: '127.0.0.1', httpPort: 0, httpsPort: 0 })

let status = null
for (let i = 0; i < 160 && status === null; i++) {
  const s = await callStatus(first.routes)
  if (s.ok) status = s
  else await wait(25)
}
assert.ok(status, 'proxy did not start: ' + first.logs.join(' | '))
const httpPort = status.httpPort
const httpsPort = status.httpsPort
assert.ok(httpPort > 0 && httpsPort > 0 && httpPort !== httpsPort)
assert.equal(status.httpsBaseUrl, 'https://127.0.0.1:' + httpsPort)
assert.equal(status.httpBaseUrl, 'http://127.0.0.1:' + httpPort)
assert.equal(status.baseUrl, status.httpsBaseUrl)
assert.match(status.httpsLoginUrl, /^https:\/\/127\.0\.0\.1:\d+\/\?token=test-token-value$/)
assert.match(status.httpLoginUrl, /^http:\/\/127\.0\.0\.1:\d+\/\?token=test-token-value$/)
assert.equal(status.loginUrl, status.httpsLoginUrl)
assert.equal(status.upstream, up1.origin)
assert.ok(Array.isArray(status.candidates) && status.candidates.every((c) => c.internal !== true))
assert.equal(status.savedAddress, null)
passed++

// state file has the fixed, persisted ports
{
  const saved = JSON.parse(readFileSync(join(dataHome, 'state.json'), 'utf8'))
  assert.equal(saved.httpPort, httpPort)
  assert.equal(saved.httpsPort, httpsPort)
  passed++
}

function httpRequest(port, path, headers = {}, scheme = 'http') {
  const transport = scheme === 'https' ? https : http
  return new Promise((resolve, reject) => {
    const req = transport.request({
      host: '127.0.0.1', port, path, method: 'GET',
      headers: { host: `127.0.0.1:${port}`, ...headers },
      ...(scheme === 'https' ? { rejectUnauthorized: false } : {}),
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (d) => { body += d })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

{
  // plain HTTP through the proxy: upstream sees the stable loopback authority
  const echo = await httpRequest(httpPort, '/echo?x=1', {
    origin: `http://127.0.0.1:${httpPort}`, referer: `http://127.0.0.1:${httpPort}/page`,
  })
  assert.equal(echo.status, 200, echo.body)
  const seen = JSON.parse(echo.body)
  assert.equal(seen.host, '127.0.0.1')
  assert.equal(seen.origin, 'http://127.0.0.1')
  assert.equal(seen.referer, 'http://127.0.0.1/page')
  assert.equal(seen.url, '/echo?x=1')
  passed++
}
{
  // HTTPS: self-signed cert covers the IP, and the same stable authority is used
  const echo = await httpRequest(httpsPort, '/echo', { origin: `https://127.0.0.1:${httpsPort}` }, 'https')
  assert.equal(echo.status, 200, echo.body)
  const seen = JSON.parse(echo.body)
  assert.equal(seen.host, '127.0.0.1')
  assert.equal(seen.origin, 'http://127.0.0.1')
  const certPem = readFileSync(join(dataHome, 'tls', '127.0.0.1', 'cert.pem'), 'utf8')
  const cert = new X509Certificate(certPem)
  assert.equal(cert.checkIP('127.0.0.1'), '127.0.0.1')
  assert.equal(cert.verify(cert.publicKey), true)
  passed++
}
{
  const redirect = await httpRequest(httpsPort, '/redirect', { origin: `https://127.0.0.1:${httpsPort}` }, 'https')
  assert.equal(redirect.status, 303)
  assert.equal(redirect.headers.location, `https://127.0.0.1:${httpsPort}/after`)
  assert.deepEqual(redirect.headers['set-cookie'], ['sid=abc; Path=/; HttpOnly'])
  const cookie = await httpRequest(httpPort, '/cookie')
  assert.deepEqual(cookie.headers['set-cookie'], ['a=1; Path=/; HttpOnly', 'b=2; Path=/'])
  passed++
}
{
  // A different upstream port must not change the authority DSH sees.
  const up2 = await startUpstream()
  const prevOrigin = currentOrigin
  currentOrigin = up2.origin
  const echo = await httpRequest(httpsPort, '/echo', { origin: `https://127.0.0.1:${httpsPort}` }, 'https')
  assert.equal(echo.status, 200, echo.body)
  assert.equal(JSON.parse(echo.body).host, '127.0.0.1')
  assert.equal(JSON.parse(echo.body).origin, 'http://127.0.0.1')
  currentOrigin = prevOrigin
  up2.server.closeAllConnections?.()
  up2.server.close()
  passed++
}
{
  const foreignOrigin = await httpRequest(httpsPort, '/echo', { origin: 'http://evil.example' }, 'https')
  assert.equal(foreignOrigin.status, 403)
  const rebound = await new Promise((resolve) => {
    const s = net.connect(httpPort, '127.0.0.1', () => {
      s.write(['GET / HTTP/1.1', 'Host: evil.example:57380', 'Connection: close', '', ''].join('\r\n'))
    })
    let buf = ''
    s.on('data', (d) => { buf += d.toString('latin1') })
    s.on('close', () => resolve(buf.split('\r\n')[0]))
    s.on('error', () => resolve('error'))
  })
  assert.match(rebound, /403/)
  const crossSite = await httpRequest(httpPort, '/echo', {
    origin: `http://127.0.0.1:${httpPort}`, 'sec-fetch-site': 'cross-site',
  })
  assert.equal(crossSite.status, 403)
  passed++
}
{
  // Upgrade (WebSocket) over HTTPS through the raw tunnel.
  const wss = await new Promise((resolve, reject) => {
    const sock = tls.connect({ host: '127.0.0.1', port: httpsPort, rejectUnauthorized: false })
    let buf = ''
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('wss timeout: ' + buf)) }, 4000)
    sock.on('secureConnect', () => {
      sock.write([
        'GET /api/remote.mux HTTP/1.1', 'Host: ' + '127.0.0.1:' + httpsPort,
        'Origin: https://127.0.0.1:' + httpsPort, 'Upgrade: websocket', 'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', '', '',
      ].join('\r\n'))
    })
    sock.on('data', (chunk) => {
      buf += chunk.toString('latin1')
      if (buf.includes('x-fence: ok') && !buf.includes('\r\n\r\nping')) sock.write('ping')
      if (buf.includes('\r\n\r\nping')) { clearTimeout(timer); sock.destroy(); resolve(buf) }
    })
    sock.on('error', (error) => { clearTimeout(timer); reject(error) })
  })
  assert.match(wss, /HTTP\/1\.1 101/)
  assert.match(wss, /x-seen-host: 127\.0\.0\.1\r\n/)
  assert.match(wss, /x-seen-origin: http:\/\/127\.0\.0\.1\r\n/)
  assert.match(wss, /x-fence: ok/)
  passed++
}
{
  // POST config validation (does not change the active address here)
  const bad = await callConfig(first.routes, { address: '10.99.99.99' })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.ok, false)
  const notIp = await callConfig(first.routes, { address: 'hello' })
  assert.equal(notIp.status, 400)
  passed++
}
{
  // Device book: add -> duplicate merge -> save hub device -> remove.
  const empty = await callApi(first.routes, '/easyremote/api/devices', 'GET')
  assert.equal(empty.status, 200)
  assert.equal(empty.body.devices.length, 0)
  const a = await callApi(first.routes, '/easyremote/api/devices', 'POST', { action: 'add', name: '测试手机', note: '我的备注' })
  assert.equal(a.body.devices.length, 1)
  const b = await callApi(first.routes, '/easyremote/api/devices', 'POST', { action: 'add', name: ' 测试手机 ' })
  assert.equal(b.body.devices.length, 2, 'manual add allows a duplicate so it can be merged deliberately')
  const merged = await callApi(first.routes, '/easyremote/api/devices', 'POST', { action: 'merge' })
  assert.equal(merged.body.merged, 1)
  assert.equal(merged.body.devices.length, 1)
  assert.match(merged.body.devices[0].note, /我的备注/)
  const deviceId = merged.body.devices[0].id
  const saved = await callApi(first.routes, '/easyremote/api/devices', 'POST', {
    action: 'save-hub', device: { id: 'hub-1', name: '测试手机', kind: 'phone', platform: 'ios', lastLoginAt: 1700000000000 },
  })
  assert.equal(saved.body.merged, true)
  assert.equal(saved.body.devices.length, 1)
  assert.deepEqual(saved.body.devices[0].hubIds, ['hub-1'])
  const savedAgain = await callApi(first.routes, '/easyremote/api/devices', 'POST', {
    action: 'save-hub', device: { id: 'hub-1', name: '换了名字', kind: 'phone', lastLoginAt: 1800000000000 },
  })
  assert.equal(savedAgain.body.devices.length, 1)
  assert.equal(savedAgain.body.devices[0].name, '测试手机')
  assert.equal(savedAgain.body.devices[0].lastLoginAt, 1800000000000)
  const renamed = await callApi(first.routes, '/easyremote/api/devices', 'POST', { action: 'rename', id: deviceId, name: '我的手机' })
  assert.equal(renamed.body.devices[0].name, '我的手机')
  const book = JSON.parse(readFileSync(join(dataHome, 'devices.json'), 'utf8'))
  assert.equal(book.devices.length, 1)
  assert.equal(book.devices[0].name, '我的手机')
  const removed = await callApi(first.routes, '/easyremote/api/devices', 'POST', { action: 'remove', id: deviceId })
  assert.equal(removed.body.devices.length, 0)
  passed++
}

// --- remote asset optimizer: Office deferral + Brotli ----------------------
{
  const assetsMod = await import('./lib/assets.js')
  const {
    createAssetOptimizer, prepareOfficeSource, deferOfficeInBundle, rewritePluginUrls,
    officeEntryUrl, selectEncoding, stripOptimizationFlag, OFFICE_MODULE_ID,
  } = assetsMod
  const { gzipSync, gunzipSync, brotliDecompressSync } = await import('node:zlib')

  assert.equal(selectEncoding('gzip, deflate'), 'gzip')
  assert.equal(selectEncoding('gzip, br'), 'br')
  assert.equal(selectEncoding('br;q=0.5, gzip;q=1'), 'gzip')
  assert.equal(selectEncoding(''), 'identity')

  const officeBody = 'window.__ModuleLoader__.load({\n'
    + '  id: ' + JSON.stringify(OFFICE_MODULE_ID) + ',\n'
    + '  factory(require) { return { inject: [], apply() {}, officeViewers() { return [] } } },\n'
    + '});'
  const bundle = 'window.__ModuleLoader__.load({ id: "@deepseek-ai/dsh-x", factory() { return {} } });\n'
    + officeBody + '\n'
    + 'window.__ModuleLoader__.load({ id: "@deepseek-ai/dsh-y", factory() { return {} } });'
  const prepared = prepareOfficeSource(officeBody)
  assert.ok(prepared !== null)
  assert.match(prepared.stub, /__easyremote_assets\/office-/)
  assert.equal(prepareOfficeSource('console.log(1)'), null)

  const deferred = deferOfficeInBundle(bundle, prepared)
  assert.equal(deferred.deferred, true)
  assert.ok(!deferred.source.includes('officeViewers() { return [] }'))
  assert.ok(deferred.source.includes('dsh-y'))
  assert.equal(deferOfficeInBundle(bundle, null).deferred, false)

  const html = '<script>window.__DSH_BOOT__ = '
    + JSON.stringify({ entries: [{ id: OFFICE_MODULE_ID, url: 'plugins/??' + OFFICE_MODULE_ID + '/client.js&rev=abc' }] })
    + '</script><link href="./plugins/??@x/client.js&rev=1">'
  assert.match(officeEntryUrl(html), /rev=abc$/)
  assert.match(rewritePluginUrls(html, 'v1-hash'), /rev=1&_er=v1-hash/)
  assert.equal(stripOptimizationFlag('/plugins/??a/client.js&rev=1&_er=v1-hash'), '/plugins/??a/client.js&rev=1')

  const fetched = []
  const optimizer = createAssetOptimizer({
    log: { warn() {} },
    fetchUpstream: async (url) => {
      fetched.push(url)
      return { status: 200, headers: { 'content-type': 'text/javascript' }, body: Buffer.from(officeBody) }
    },
  })
  const fakeRes = () => {
    const out = { status: 0, headers: null, body: null, ended: false }
    out.writeHead = (code, headers) => { out.status = code; out.headers = headers }
    out.end = (chunk) => { out.body = chunk ?? null; out.ended = true }
    out.destroy = () => { out.ended = true }
    return out
  }
  const fakeUpstream = (buf, headers) => Object.assign(Readable.from([buf]), { statusCode: 200, headers })

  // 1) HTML shell: rewrite plugin URLs and read the Office module source.
  const resHtml = fakeRes()
  const handledHtml = await optimizer.respond(
    { method: 'GET', url: '/', headers: { 'accept-encoding': 'br' } },
    resHtml, fakeUpstream(Buffer.from(html), { 'content-type': 'text/html; charset=utf-8' }),
  )
  assert.equal(handledHtml, true)
  assert.equal(fetched.length, 1)
  assert.match(fetched[0], /rev=abc$/)
  assert.equal(resHtml.headers['x-easyremote-assets'], 'deferred-office-shell')
  assert.match(brotliDecompressSync(resHtml.body).toString('utf8'), /_er=v1-/)

  // 2) Combined plugin bundle: the Office module is replaced by the stub.
  const resBundle = fakeRes()
  const handledBundle = await optimizer.respond(
    { method: 'GET', url: '/plugins/??a,b&rev=c&_er=x', headers: { 'accept-encoding': 'gzip, br' } },
    resBundle, fakeUpstream(gzipSync(Buffer.from(bundle)), { 'content-type': 'text/javascript; charset=utf-8', 'content-encoding': 'gzip' }),
  )
  assert.equal(handledBundle, true)
  assert.equal(resBundle.headers['x-easyremote-assets'], 'office-deferred')
  assert.equal(resBundle.headers['content-encoding'], 'br')
  const deferredBody = brotliDecompressSync(resBundle.body).toString('utf8')
  assert.ok(!deferredBody.includes('officeViewers() { return [] }'))
  assert.match(deferredBody, /dsh-y/)

  // 3) On-demand Office asset, its content revision, and a 304 round trip.
  const resOffice = fakeRes()
  assert.equal(await optimizer.serveBeforeUpstream({ method: 'GET', url: prepared.url, headers: { 'accept-encoding': 'gzip' } }, resOffice), true)
  assert.equal(resOffice.status, 200)
  assert.equal(resOffice.headers['x-easyremote-assets'], 'office-on-demand')
  const fullSource = gunzipSync(resOffice.body).toString('utf8')
  assert.match(fullSource, /@easyremote\/office-/)
  assert.ok(!fullSource.includes(JSON.stringify(OFFICE_MODULE_ID) + ','))

  const resCached = fakeRes()
  const cached = await optimizer.serveBeforeUpstream(
    { method: 'GET', url: '/plugins/??a,b&rev=c&_er=x', headers: { 'accept-encoding': 'br', 'if-none-match': resBundle.headers.etag } },
    resCached,
  )
  assert.equal(cached, true)
  assert.equal(resCached.status, 304)
  passed++
}

// --- persistence across a re-apply (same data dir, same ports) -------------
for (const dispose of [...first.cleanups].reverse()) await dispose()
await wait(80)
{
  const saved = JSON.parse(readFileSync(join(dataHome, 'state.json'), 'utf8'))
  assert.equal(saved.httpPort, httpPort)
  assert.equal(saved.httpsPort, httpsPort)
  const second = makeCtx()
  apply(second.ctx, { address: '127.0.0.1', httpPort: 0, httpsPort: 0 })
  let s2 = null
  for (let i = 0; i < 160 && s2 === null; i++) {
    const s = await callStatus(second.routes)
    if (s.ok) s2 = s
    else await wait(25)
  }
  assert.ok(s2, 'second apply did not start')
  assert.equal(s2.httpPort, httpPort, 'HTTP port must stay fixed across restarts')
  assert.equal(s2.httpsPort, httpsPort, 'HTTPS port must stay fixed across restarts')
  for (const dispose of [...second.cleanups].reverse()) await dispose()
  passed++
}

up1.server.closeAllConnections?.()
up1.server.close()
console.log(`dsh-easyremote selftest: ${passed} checks passed`)
