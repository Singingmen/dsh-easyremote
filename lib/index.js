/**
 * dsh-easyremote — Host half.
 *
 * Publishes this Host's own web listener on an address the user chooses (the
 * local EasyTier IP by default suggested: the first `et_*` IPv4 interface).
 * The upstream DSH port is read live from `ctx.webServer`; this plugin owns
 * two stable, persisted ports (HTTP + HTTPS) bound to that one address only.
 *
 * HTTP and HTTPS (self-signed, IP SAN) listeners both proxy HTTP requests and
 * WebSocket upgrades to the real DSH listener. Every request is rewritten to
 * a *stable* loopback authority (127.0.0.1) so DSH's cookie name/audience no
 * longer changes when the Desktop Host picks a new random port: with the
 * logoutRealm override in cordis.patch.yml the phone stays logged in across
 * Host restarts. Inbound Host and Origin must match the public EasyTier
 * authority, otherwise the request is refused before any rewrite.
 *
 * Routes (authenticated):
 *   GET  /easyremote/api/status  -> state, URLs, token login URLs, candidates
 *   POST /easyremote/api/config  -> { address } | { reassignPorts: true }
 *
 * Token URLs come from the official `webserver/entry-url` event per request;
 * they are never persisted or logged by this plugin.
 */
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensureCertificate } from './tls.js'
import { createAssetOptimizer, stripOptimizationFlag } from './assets.js'

export const name = 'dsh-easyremote'
export const inject = ['webServer']

const DEFAULT_HTTP_PORT = 57380
const DEFAULT_HTTPS_PORT = 57382
const RETRY_MS = 3000
const MAX_BODY = 16 * 1024
const HOP_BY_HOP = new Set([
  'connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer',
])

/**
 * Authority every proxied request is rewritten to. It is intentionally
 * independent of the random Desktop web port: DSH derives the browser cookie
 * name and its signed audience from the Host header, so a constant loopback
 * authority keeps a login valid across Desktop restarts.
 */
export const STABLE_AUTHORITY = Object.freeze({ host: '127.0.0.1', origin: 'http://127.0.0.1' })

/** Normalize an untrusted row config without pulling in a schema dependency. */
export function normalizeConfig(config) {
  const c = config && typeof config === 'object' ? config : {}
  const validPort = (value) => Number.isInteger(value) && value >= 0 && value <= 65535
  const httpPort = validPort(c.httpPort) ? c.httpPort : validPort(c.port) ? c.port : null
  const httpsPort = validPort(c.httpsPort) ? c.httpsPort : null
  const prefix = typeof c.interfacePrefix === 'string' && c.interfacePrefix !== '' ? c.interfacePrefix : 'et_'
  const address = typeof c.address === 'string' && c.address !== '' ? c.address : null
  if (address !== null && net.isIPv4(address) === false) {
    throw new Error(`easyremote: config.address must be an IPv4 literal, got ${JSON.stringify(address)}`)
  }
  return {
    enabled: c.enabled !== false,
    tls: c.tls !== false,
    optimize: c.optimize !== false,
    interfacePrefix: prefix,
    address,
    httpPort,
    httpsPort,
  }
}

/** First non-internal IPv4 address of an interface whose name starts with the prefix. */
export function findEasyTierAddress(interfaces, prefix = 'et_') {
  for (const [name, list] of Object.entries(interfaces ?? {})) {
    if (!name.startsWith(prefix)) continue
    for (const info of list ?? []) {
      const v4 = info.family === 'IPv4' || info.family === 4
      if (v4 && info.internal !== true && typeof info.address === 'string') return { name, address: info.address }
    }
  }
  return null
}

/** All IPv4 addresses on local interfaces (the panel offers them as candidates). */
export function listIpv4Candidates(interfaces = os.networkInterfaces()) {
  const list = []
  for (const [name, addrs] of Object.entries(interfaces ?? {})) {
    for (const info of addrs ?? []) {
      const v4 = info.family === 'IPv4' || info.family === 4
      if (v4 && typeof info.address === 'string') list.push({ name, address: info.address, internal: info.internal === true })
    }
  }
  return list
}

/** The upstream listener facts the proxy connects to and detects redirects with. */
export function upstreamOf(webServer) {
  const url = new URL(webServer.getOrigin())
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  return {
    protocol: url.protocol,
    hostname: url.hostname.replace(/^\[|\]$/g, ''),
    port,
    origin: url.origin,
    host: url.host,
  }
}

function rewriteReferer(value, authority) {
  try {
    const u = new URL(value)
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return authority.origin + u.pathname + u.search + u.hash
    }
  } catch { /* keep an unparsable header verbatim */ }
  return value
}

/** Rewrite request headers to the stable loopback authority. */
export function rewriteRequestHeaders(headers, authority) {
  const out = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value === undefined) continue
    const k = name.toLowerCase()
    if (HOP_BY_HOP.has(k)) continue
    if (k === 'host') { out.host = authority.host; continue }
    if (k === 'origin') { out.origin = authority.origin; continue }
    if (k === 'referer') { out.referer = rewriteReferer(String(value), authority); continue }
    out[k] = value
  }
  if (out.host === undefined) out.host = authority.host
  return out
}

/** Rewrite raw header pairs of a WebSocket upgrade request, preserving order and duplicates. */
export function rewriteRawRequest(rawHeaders, authority) {
  const pairs = []
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = String(rawHeaders[i])
    const value = String(rawHeaders[i + 1] ?? '')
    const k = name.toLowerCase()
    if (k === 'host') pairs.push([name, authority.host])
    else if (k === 'origin') pairs.push([name, authority.origin])
    else if (k === 'referer') pairs.push([name, rewriteReferer(value, authority)])
    else pairs.push([name, value])
  }
  if (!pairs.some(([n]) => String(n).toLowerCase() === 'host')) pairs.unshift(['Host', authority.host])
  return pairs
}

/** Remove a Domain attribute so the cookie stays host-only for the EasyTier address. */
export function rewriteSetCookie(value) {
  return String(value).replace(/;\s*domain=[^;]*/gi, '')
}

/** Keep absolute redirects on the public EasyTier origin the browser used. */
export function rewriteLocation(value, upstream, publicOrigin) {
  try {
    const u = new URL(value, upstream.origin)
    if (u.origin === upstream.origin) return publicOrigin + u.pathname + u.search + u.hash
  } catch { /* keep verbatim */ }
  return value
}

function requestPath(url) {
  if (typeof url !== 'string' || url === '') return '/'
  if (url.startsWith('http://') || url.startsWith('https://')) {
    try { const u = new URL(url); return u.pathname + u.search } catch { return '/' }
  }
  return url
}

/**
 * Whether an incoming Host names this listener's public EasyTier authority.
 * Keeps DSH's DNS-rebinding defense at the public edge: only requests
 * addressed to the configured EasyTier IP:port are rewritten to loopback.
 */
export function hostHeaderMatches(hostHeader, address, port, scheme = 'http') {
  if (typeof hostHeader !== 'string' || hostHeader === '' || /\s/.test(hostHeader)) return false
  try {
    const u = new URL(`${scheme}://${hostHeader}`)
    const defaultPort = scheme === 'https' ? 443 : 80
    return u.hostname === String(address).toLowerCase() && Number(u.port || defaultPort) === Number(port)
  } catch { return false }
}

/** Whether a browser Origin is exactly this listener's public authority. */
export function originMatchesPublic(origin, address, port, scheme = 'http') {
  if (typeof origin !== 'string') return false
  try {
    const u = new URL(origin)
    const defaultPort = scheme === 'https' ? 443 : 80
    return u.protocol === scheme + ':' && u.hostname === String(address).toLowerCase()
      && Number(u.port || defaultPort) === Number(port)
  } catch { return false }
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('request body is too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') { resolve({}); return }
      try {
        const value = JSON.parse(text)
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) resolve(value)
        else reject(Object.assign(new Error('a JSON object is expected'), { status: 400 }))
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { status: 400 }))
      }
    })
    req.on('error', reject)
  })
}

/** Forward one plain HTTP exchange to the real (random-port) DSH listener. */
function handleHttp(req, res, ctx, log, state, route, assets = null) {
  if (!hostHeaderMatches(req.headers.host, state.address, route.port, route.scheme)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end('easyremote: unexpected Host')
    return
  }
  if (req.headers.origin !== undefined && !originMatchesPublic(req.headers.origin, state.address, route.port, route.scheme)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end('easyremote: cross-origin request refused')
    return
  }
  let upstream
  try { upstream = upstreamOf(ctx.webServer) } catch {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('easyremote: upstream listener is unavailable')
    return
  }
  const headers = rewriteRequestHeaders(req.headers, STABLE_AUTHORITY)
  const transport = upstream.protocol === 'https:' ? https : http
  const forward = () => forwardRequest(req, res, transport, upstream, headers, route, assets)
  if (assets === null) { forward(); return }
  Promise.resolve(assets.serveBeforeUpstream(req, res)).then(
    (served) => { if (!served && !res.writableEnded) forward() },
    () => { if (!res.writableEnded) forward() },
  )
}

/** Send one upstream request, letting the optimizer rewrite the response when it can. */
function forwardRequest(req, res, transport, upstream, headers, route, assets) {
  const publicOrigin = `${route.scheme}://${req.headers.host}`
  const pipeThrough = (upRes) => {
    const out = {}
    for (const [k, v] of Object.entries(upRes.headers)) {
      if (v === undefined) continue
      const lk = k.toLowerCase()
      if (lk === 'connection' || lk === 'keep-alive' || lk === 'transfer-encoding') continue
      if (lk === 'location') { out[k] = rewriteLocation(String(v), upstream, publicOrigin); continue }
      if (lk === 'set-cookie') {
        out[k] = Array.isArray(v) ? v.map(rewriteSetCookie) : rewriteSetCookie(String(v))
        continue
      }
      out[k] = v
    }
    res.writeHead(upRes.statusCode ?? 502, out)
    upRes.pipe(res)
    upRes.on('error', () => res.destroy())
  }
  let upReq
  try {
    upReq = transport.request({
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port,
      method: req.method,
      // The cache-busting flag this proxy adds must never reach the Host.
      path: requestPath(assets === null ? req.url : stripOptimizationFlag(req.url)),
      headers,
      ...(upstream.protocol === 'https:' ? { rejectUnauthorized: false } : {}),
    }, (upRes) => {
      if (assets === null) { pipeThrough(upRes); return }
      Promise.resolve(assets.respond(req, res, upRes)).then(
        (handled) => { if (!handled && !res.headersSent) pipeThrough(upRes) },
        () => { if (!res.writableEnded) res.destroy() },
      )
    })
  } catch {
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('easyremote: upstream request failed')
    return
  }
  upReq.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end('easyremote: upstream unreachable')
    } else {
      res.destroy()
    }
  })
  req.on('error', () => upReq.destroy())
  req.on('aborted', () => upReq.destroy())
  res.on('close', () => { if (!res.writableEnded) upReq.destroy() })
  req.pipe(upReq)
}

/** Forward one WebSocket (or any HTTP Upgrade) exchange through a raw TCP tunnel. */
function handleUpgrade(req, socket, head, ctx, log, state, route) {
  if (!hostHeaderMatches(req.headers.host, state.address, route.port, route.scheme)) {
    socket.destroy()
    return
  }
  if (req.headers.origin !== undefined && !originMatchesPublic(req.headers.origin, state.address, route.port, route.scheme)) {
    socket.destroy()
    return
  }
  let upstream
  try { upstream = upstreamOf(ctx.webServer) } catch {
    socket.destroy()
    return
  }
  const target = net.connect({ host: upstream.hostname, port: upstream.port })
  let closed = false
  const teardown = () => {
    if (closed) return
    closed = true
    target.destroy()
    socket.destroy()
  }
  target.once('connect', () => {
    try {
      const lines = [`${req.method ?? 'GET'} ${requestPath(req.url)} HTTP/${req.httpVersion ?? '1.1'}`]
      for (const [n, v] of rewriteRawRequest(req.rawHeaders, STABLE_AUTHORITY)) lines.push(`${n}: ${v}`)
      target.write(lines.join('\r\n') + '\r\n\r\n')
      if (head && head.length > 0) target.write(head)
      socket.pipe(target)
      target.pipe(socket)
    } catch {
      teardown()
    }
  })
  target.on('error', teardown)
  socket.on('error', teardown)
  socket.on('close', () => { if (!closed) { closed = true; target.destroy() } })
  target.on('close', () => { if (!closed) { closed = true; socket.destroy() } })
}

/** Where persistent plugin state (port choices, saved address, TLS certs) lives. */
export function resolveDataDir() {
  if (process.env.DSH_EASYREMOTE_HOME) return process.env.DSH_EASYREMOTE_HOME
  const home = process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(os.homedir(), '.dsh')
  return join(home, 'easyremote')
}

/** Read persisted state; tolerate absence and malformed content. */
export function readState(file) {
  const empty = { version: 1, address: null, httpPort: null, httpsPort: null }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object') return empty
    if (typeof raw.address === 'string' && net.isIPv4(raw.address)) empty.address = raw.address
    for (const key of ['httpPort', 'httpsPort']) {
      if (Number.isInteger(raw[key]) && raw[key] > 0 && raw[key] <= 65535) empty[key] = raw[key]
    }
    return empty
  } catch { return empty }
}

/** Trim/collapse a device name for duplicate detection. */
function normalizeDeviceName(name) {
  return String(name ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
}

function optionalString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, 200) : undefined
}

function optionalTimestamp(value) {
  return Number.isFinite(value) && value > 0 ? Number(value) : undefined
}

/** One saved-device record; undefined optional fields are dropped by JSON.stringify. */
function cleanDevice(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null
  const name = optionalString(raw.name)
  if (name === undefined) return null
  return {
    id: optionalString(raw.id) ?? `dev-${randomUUID()}`,
    name,
    note: typeof raw.note === 'string' ? raw.note.slice(0, 1000) : '',
    hubIds: [...new Set((Array.isArray(raw.hubIds) ? raw.hubIds : []).filter((x) => typeof x === 'string' && x !== ''))],
    kind: optionalString(raw.kind),
    model: optionalString(raw.model),
    platform: optionalString(raw.platform),
    browser: optionalString(raw.browser),
    lastLoginAt: optionalTimestamp(raw.lastLoginAt),
    createdAt: optionalTimestamp(raw.createdAt) ?? now,
    updatedAt: optionalTimestamp(raw.updatedAt) ?? now,
  }
}

/** Read the plugin's own device book (independent of DSH's live device directory). */
export function readDeviceBook(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const list = raw && Array.isArray(raw.devices) ? raw.devices : []
    return { version: 1, devices: list.map((item) => cleanDevice(item)).filter(Boolean) }
  } catch { return { version: 1, devices: [] } }
}

/** Fold one device record into another for the "save"/"merge duplicates" operations. */
export function mergeDeviceInto(target, source) {
  target.hubIds = [...new Set([...target.hubIds, ...(source.hubIds ?? [])])]
  const note = optionalString(source.note)
  if (note !== undefined && !target.note.includes(note)) {
    target.note = target.note === '' ? note : `${target.note}；${note}`
  }
  for (const key of ['kind', 'model', 'platform', 'browser']) {
    if (!target[key] && source[key]) target[key] = source[key]
  }
  if (source.lastLoginAt !== undefined && (target.lastLoginAt === undefined || source.lastLoginAt > target.lastLoginAt)) {
    target.lastLoginAt = source.lastLoginAt
  }
  target.createdAt = Math.min(target.createdAt, source.createdAt ?? target.createdAt)
  target.updatedAt = Math.max(target.updatedAt, source.updatedAt ?? target.updatedAt)
  return target
}

/** Merge saved devices that share a normalized name or a DSH device id. */
export function dedupeDevices(devices) {
  const out = []
  let merged = 0
  for (const raw of devices) {
    const device = cleanDevice(raw)
    if (!device) continue
    const hit = out.find((item) =>
      normalizeDeviceName(item.name) === normalizeDeviceName(device.name)
      || device.hubIds.some((id) => item.hubIds.includes(id)))
    if (hit) { mergeDeviceInto(hit, device); merged++ } else out.push(device)
  }
  return { devices: out, merged }
}

/** True when host:port is bindable right now. */
export function canListen(host, port) {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.once('error', () => resolve(false))
    probe.listen(port, host, () => { probe.close(() => resolve(true)) })
  })
}

/** Ask the OS for one free ephemeral port on host. */
export function freePort(host) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, host, () => {
      const addr = probe.address()
      const port = typeof addr === 'object' && addr !== null ? addr.port : null
      probe.close(() => { if (port) resolve(port); else reject(new Error('no port was assigned')) })
    })
  })
}

function listenOn(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => { server.off('listening', onListening); reject(error) }
    const onListening = () => { server.off('error', onError); resolve() }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

function configureTimeouts(server) {
  // Long-lived SSE/WebSocket streams must not be cut by Node's default request timeout.
  server.requestTimeout = 0
  server.headersTimeout = 60_000
  server.keepAliveTimeout = 65_000
  server.on('clientError', (error, socket) => {
    try { socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n') } catch { socket.destroy() }
  })
}

function explainListenError(error, address) {
  if (error && error.code === 'EADDRINUSE') return `port is already in use on ${address}; use "reassign ports" in the panel`
  if (error && error.code === 'EADDRNOTAVAIL') return `address ${address} is not assigned to a local interface (is EasyTier connected?)`
  if (error && error.code === 'EACCES') return 'permission denied while binding the configured port'
  return String(error?.message ?? error)
}

/**
 * Apply the bundle: own the HTTP(S) proxies, configure persistence, register routes.
 * @param ctx - Cordis context carrying `webServer`.
 * @param config - optional `address`, `httpPort`, `httpsPort`, `interfacePrefix`, `tls`, `enabled`.
 */
export function apply(ctx, config) {
  let cfg
  try { cfg = normalizeConfig(config) } catch (error) {
    ctx.logger?.warn?.(`easyremote: invalid config: ${error.message}`)
    return
  }
  const log = (() => {
    try { return ctx.logger?.('easyremote') ?? ctx.logger ?? console } catch { return console }
  })()
  const dataDir = resolveDataDir()
  const stateFile = join(dataDir, 'state.json')
  const stored = readState(stateFile)
  const deviceFile = join(dataDir, 'devices.json')
  const deviceBook = readDeviceBook(deviceFile)

  const state = {
    phase: 'starting',
    address: null,
    interfaceName: null,
    addressSource: null,
    port: null,
    httpPort: null,
    httpsPort: null,
    error: null,
    startedAt: null,
  }

  let servers = []
  let timer = null
  let disposed = false
  let active = false
  let rerun = false
  let generation = 0
  let forceEphemeral = false

  // First-paint optimizer: defer the Office preview bundle and re-encode JS/CSS
  // with Brotli. Every failure path falls back to plain passthrough.
  const assets = cfg.optimize
    ? createAssetOptimizer({
      log,
      fetchUpstream(url, headers) {
        return new Promise((resolve, reject) => {
          const upstream = upstreamOf(ctx.webServer)
          const transport = upstream.protocol === 'https:' ? https : http
          const cookie = headers && typeof headers.cookie === 'string' ? headers.cookie : undefined
          const upReq = transport.request({
            protocol: upstream.protocol,
            hostname: upstream.hostname,
            port: upstream.port,
            method: 'GET',
            path: url.startsWith('/') ? url : '/' + url,
            headers: {
              host: STABLE_AUTHORITY.host,
              accept: '*/*',
              'accept-encoding': 'identity',
              ...(cookie === undefined ? {} : { cookie }),
            },
            ...(upstream.protocol === 'https:' ? { rejectUnauthorized: false } : {}),
          }, (upRes) => {
            const chunks = []
            upRes.on('data', (chunk) => chunks.push(chunk))
            upRes.on('end', () => resolve({ status: upRes.statusCode ?? 0, headers: upRes.headers, body: Buffer.concat(chunks) }))
            upRes.on('error', reject)
          })
          upReq.on('error', reject)
          upReq.end()
        })
      },
    })
    : null

  const persist = () => {
    try {
      mkdirSync(dataDir, { recursive: true })
      writeFileSync(stateFile, JSON.stringify(stored, null, 2) + '\n')
    } catch (error) {
      log.warn?.(`easyremote: could not persist state: ${String(error?.message ?? error)}`)
    }
  }

  const persistDevices = () => {
    try {
      mkdirSync(dataDir, { recursive: true })
      writeFileSync(deviceFile, JSON.stringify(deviceBook, null, 2) + '\n')
    } catch (error) {
      log.warn?.(`easyremote: could not persist device book: ${String(error?.message ?? error)}`)
    }
  }

  const clearTimer = () => { if (timer !== null) { clearTimeout(timer); timer = null } }
  const scheduleRetry = () => {
    clearTimer()
    if (disposed) return
    timer = setTimeout(() => { timer = null; void start() }, RETRY_MS)
    timer.unref?.()
  }

  function closeServers() {
    const old = servers
    servers = []
    for (const { server } of old) {
      try { server.closeAllConnections?.() } catch {}
      try { server.close() } catch {}
    }
  }

  function nameForAddress(address) {
    return listIpv4Candidates().find((item) => item.address === address)?.name ?? 'manual'
  }

  function resolveAddress() {
    if (stored.address) {
      return { address: stored.address, name: nameForAddress(stored.address), source: 'saved' }
    }
    if (cfg.address) return { address: cfg.address, name: nameForAddress(cfg.address), source: 'config' }
    const found = findEasyTierAddress(os.networkInterfaces(), cfg.interfacePrefix)
    return found ? { ...found, source: 'auto' } : null
  }

  async function ensurePort(kind, host) {
    const key = kind === 'http' ? 'httpPort' : 'httpsPort'
    if (stored[key] !== null) return stored[key]
    const requested = kind === 'http' ? cfg.httpPort : cfg.httpsPort
    const fallback = kind === 'http' ? DEFAULT_HTTP_PORT : DEFAULT_HTTPS_PORT
    let preferred = forceEphemeral ? null : (requested === null ? fallback : requested === 0 ? null : requested)
    if (preferred !== null) {
      const other = kind === 'http' ? stored.httpsPort : stored.httpPort
      if (preferred === other || !(await canListen(host, preferred))) preferred = null
    }
    let chosen = null
    for (let attempt = 0; attempt < 5 && chosen === null; attempt++) {
      const candidate = await freePort(host)
      if (candidate !== stored.httpPort && candidate !== stored.httpsPort) chosen = candidate
    }
    if (chosen === null) throw new Error('could not allocate a free port')
    stored[key] = preferred ?? chosen
    persist()
    return stored[key]
  }

  async function startOnce() {
    if (disposed || !cfg.enabled) return
    const myGen = ++generation
    const local = []
    try {
      const found = resolveAddress()
      if (found === null) {
        state.phase = 'waiting'
        state.address = null
        state.interfaceName = null
        state.addressSource = null
        state.error = `no ${cfg.interfacePrefix}* IPv4 interface found; enter this device's EasyTier IP in the panel`
        scheduleRetry()
        return
      }
      state.phase = 'starting'
      state.address = found.address
      state.interfaceName = found.name ?? 'manual'
      state.addressSource = found.source
      state.error = null
      const host = found.address
      const httpPort = await ensurePort('http', host)
      let httpsPort = null
      let tlsMaterial = null
      if (cfg.tls) {
        httpsPort = await ensurePort('https', host)
        tlsMaterial = ensureCertificate(host, join(dataDir, 'tls'))
      }
      if (myGen !== generation || disposed) return

      const makeRoute = (scheme, port) => ({ scheme, port })
      const httpRoute = makeRoute('http', httpPort)
      const httpServer = http.createServer((req, res) => handleHttp(req, res, ctx, log, state, httpRoute, assets))
      httpServer.on('upgrade', (req, socket, head) => handleUpgrade(req, socket, head, ctx, log, state, httpRoute))
      configureTimeouts(httpServer)
      await listenOn(httpServer, httpPort, host)
      local.push({ server: httpServer, port: httpPort })

      if (cfg.tls) {
        const httpsRoute = makeRoute('https', httpsPort)
        const httpsServer = https.createServer({ key: tlsMaterial.key, cert: tlsMaterial.cert },
          (req, res) => handleHttp(req, res, ctx, log, state, httpsRoute, assets))
        httpsServer.on('upgrade', (req, socket, head) => handleUpgrade(req, socket, head, ctx, log, state, httpsRoute))
        configureTimeouts(httpsServer)
        await listenOn(httpsServer, httpsPort, host)
        local.push({ server: httpsServer, port: httpsPort })
      }

      if (myGen !== generation || disposed) {
        for (const { server } of local) { try { server.close() } catch {} }
        return
      }

      const onRuntimeError = (error) => {
        if (disposed) return
        log.warn?.(`easyremote: listener error: ${String(error?.message ?? error)}`)
        state.phase = 'error'
        state.error = String(error?.message ?? error)
        closeServers()
        scheduleRetry()
      }
      for (const { server } of local) server.on('error', onRuntimeError)

      servers = local
      state.phase = 'listening'
      state.httpPort = httpPort
      state.httpsPort = httpsPort
      state.port = httpPort
      state.startedAt = Date.now()
      state.error = null
      forceEphemeral = false
      log.info?.(`easyremote: listening on http://${host}:${httpPort}${httpsPort === null ? '' : ` and https://${host}:${httpsPort}`}`)
    } catch (error) {
      for (const { server } of local) { try { server.close() } catch {} }
      if (myGen !== generation || disposed) return
      state.phase = 'error'
      state.error = explainListenError(error, state.address)
      log.warn?.(`easyremote: cannot start listeners: ${state.error}`)
      scheduleRetry()
    }
  }

  async function start() {
    if (disposed || !cfg.enabled) return
    if (active) { rerun = true; return }
    active = true
    try {
      do { rerun = false; await startOnce() } while (rerun && !disposed)
    } finally { active = false }
  }

  function requestRestart() {
    if (disposed) return
    generation++
    clearTimer()
    closeServers()
    state.phase = 'starting'
    state.error = null
    state.startedAt = null
    state.httpPort = null
    state.httpsPort = null
    state.port = null
    void start()
  }

  function stop() {
    disposed = true
    generation++
    clearTimer()
    closeServers()
    state.phase = 'stopped'
  }

  /** Collect the official token entry URL for one public base. Never logs the URL. */
  function loginUrlFor(base) {
    try {
      const entries = []
      ctx.emit(ctx.webServer, 'webserver/entry-url', base, entries)
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          try {
            const url = new URL(entry.url)
            if (url.searchParams.getAll('token').length === 1 && url.searchParams.get('token') !== null) return entry.url
          } catch { /* skip malformed entry */ }
        }
      }
    } catch (error) {
      log.warn?.(`easyremote: could not read entry URLs: ${String(error?.message ?? error)}`)
    }
    return null
  }

  function statusPayload() {
    let upstream = null
    try { upstream = upstreamOf(ctx.webServer).origin } catch {}
    const listening = state.phase === 'listening'
    const httpBaseUrl = listening && state.address !== null && state.httpPort !== null
      ? `http://${state.address}:${state.httpPort}` : null
    const httpsBaseUrl = listening && state.address !== null && state.httpsPort !== null
      ? `https://${state.address}:${state.httpsPort}` : null
    const primary = httpsBaseUrl ?? httpBaseUrl
    const detected = findEasyTierAddress(os.networkInterfaces(), cfg.interfacePrefix)
    return {
      ok: listening,
      phase: state.phase,
      address: state.address,
      interfaceName: state.interfaceName,
      addressSource: state.addressSource,
      savedAddress: stored.address,
      port: state.httpPort,
      httpPort: state.httpPort,
      httpsPort: state.httpsPort,
      tls: cfg.tls,
      baseUrl: primary,
      httpBaseUrl,
      httpsBaseUrl,
      loginUrl: primary === null ? null : loginUrlFor(primary),
      httpLoginUrl: httpBaseUrl === null ? null : loginUrlFor(httpBaseUrl),
      httpsLoginUrl: httpsBaseUrl === null ? null : loginUrlFor(httpsBaseUrl),
      upstream,
      authority: STABLE_AUTHORITY.origin,
      candidates: listIpv4Candidates().filter((item) => !item.internal),
      detectedAddress: detected ? detected.address : null,
      interfacePrefix: cfg.interfacePrefix,
      optimize: {
        enabled: cfg.optimize,
        officeDeferred: assets !== null && assets.deferred,
      },
      error: state.error,
      startedAt: state.startedAt,
    }
  }

  ctx.effect(() => () => stop(), 'easyremote: proxy lifetime')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/easyremote/api/status',
    auth: 'required',
    handler(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' })
        res.end('method not allowed')
        return
      }
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end()
        return
      }
      sendJson(res, 200, statusPayload())
    },
  }), 'easyremote: status API')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/easyremote/api/config',
    auth: 'required',
    async handler(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'text/plain; charset=utf-8' })
        res.end('method not allowed')
        return
      }
      try {
        const body = await readJson(req)
        let changed = false
        if (Object.prototype.hasOwnProperty.call(body, 'address')) {
          const raw = body.address
          if (raw === null || raw === '') {
            stored.address = null
            changed = true
          } else {
            const address = String(raw).trim()
            if (!net.isIPv4(address)) { sendJson(res, 400, { ok: false, error: '不是 IPv4 地址' }); return }
            if (!listIpv4Candidates().some((item) => item.address === address)) {
              sendJson(res, 400, { ok: false, error: '该地址不在本机网卡上，请填写 EasyTier 分配给本机的 IP' })
              return
            }
            stored.address = address
            changed = true
          }
        }
        if (body.reassignPorts === true) {
          stored.httpPort = null
          stored.httpsPort = null
          forceEphemeral = true
          changed = true
        }
        if (!changed) { sendJson(res, 400, { ok: false, error: 'send { address } or { reassignPorts: true }' }); return }
        persist()
        requestRestart()
        sendJson(res, 200, { ok: true })
      } catch (error) {
        const status = error && Number.isInteger(error.status) ? error.status : 500
        sendJson(res, status, { ok: false, error: String(error?.message ?? error) })
      }
    },
  }), 'easyremote: config API')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/easyremote/api/devices',
    auth: 'required',
    async handler(req, res) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end()
          return
        }
        sendJson(res, 200, { ok: true, devices: deviceBook.devices })
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'GET, HEAD, POST', 'content-type': 'text/plain; charset=utf-8' })
        res.end('method not allowed')
        return
      }
      try {
        const body = await readJson(req)
        const action = typeof body.action === 'string' ? body.action : ''
        const now = Date.now()
        if (action === 'add') {
          const name = optionalString(body.name)
          if (name === undefined) { sendJson(res, 400, { ok: false, error: '设备名称不能为空' }); return }
          const record = cleanDevice({ name, note: typeof body.note === 'string' ? body.note : '', createdAt: now, updatedAt: now })
          deviceBook.devices.push(record)
          persistDevices()
          sendJson(res, 200, { ok: true, devices: deviceBook.devices })
          return
        }
        if (action === 'save-hub') {
          const raw = body.device && typeof body.device === 'object' ? body.device : null
          if (!raw || typeof raw.id !== 'string' || raw.id === '') { sendJson(res, 400, { ok: false, error: '缺少设备 id' }); return }
          const incoming = cleanDevice({
            name: optionalString(raw.name) ?? '未命名设备',
            hubIds: [raw.id],
            kind: raw.kind, model: raw.model, platform: raw.platform, browser: raw.browser,
            lastLoginAt: raw.lastLoginAt, createdAt: now, updatedAt: now,
          })
          const existing = deviceBook.devices.find((item) => item.hubIds.includes(raw.id))
            ?? deviceBook.devices.find((item) => normalizeDeviceName(item.name) === normalizeDeviceName(incoming.name))
          let merged = false
          if (existing) {
            incoming.id = existing.id
            mergeDeviceInto(existing, incoming)
            existing.updatedAt = now
            merged = true
          } else {
            deviceBook.devices.push(incoming)
          }
          persistDevices()
          sendJson(res, 200, { ok: true, devices: deviceBook.devices, merged })
          return
        }
        if (action === 'merge') {
          const result = dedupeDevices(deviceBook.devices)
          deviceBook.devices = result.devices
          persistDevices()
          sendJson(res, 200, { ok: true, devices: deviceBook.devices, merged: result.merged })
          return
        }
        if (action === 'remove') {
          const id = typeof body.id === 'string' ? body.id : ''
          const before = deviceBook.devices.length
          deviceBook.devices = deviceBook.devices.filter((item) => item.id !== id)
          persistDevices()
          sendJson(res, 200, { ok: true, devices: deviceBook.devices, removed: before - deviceBook.devices.length })
          return
        }
        if (action === 'rename') {
          const item = deviceBook.devices.find((entry) => entry.id === body.id)
          const name = optionalString(body.name)
          if (!item || name === undefined) { sendJson(res, 400, { ok: false, error: '未找到设备或名称为空' }); return }
          item.name = name
          item.updatedAt = now
          persistDevices()
          sendJson(res, 200, { ok: true, devices: deviceBook.devices })
          return
        }
        sendJson(res, 400, { ok: false, error: 'unknown action' })
      } catch (error) {
        const status = error && Number.isInteger(error.status) ? error.status : 500
        sendJson(res, status, { ok: false, error: String(error?.message ?? error) })
      }
    },
  }), 'easyremote: device book API')

  if (cfg.enabled) void start()
  else state.phase = 'disabled'
}
