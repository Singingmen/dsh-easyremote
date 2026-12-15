/**
 * Remote asset optimization: defer the Office preview bundle out of the first
 * paint, and re-encode first-paint JS/CSS with Brotli when the browser
 * negotiates it.
 *
 * Why: the Desktop Host serves every plugin's client bundle in four combined
 * `plugins/??…` requests. One of them (@huanlin/dsh-plugin-better-sidebar-plugin-office,
 * ~22 MB raw / ~5.4 MB gzip) is only needed once a docx/xlsx/pptx file is
 * opened. On a metered virtual network (EasyTier relay) that single module is
 * ~half of the first load.
 *
 * The optimizer sits in the plain-HTTP proxy path, buffers only the responses
 * it rewrites, and keeps a bounded in-memory cache with content-based ETags so
 * a reload costs a 304 instead of a re-transfer.
 */
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { brotliCompress, brotliDecompress, constants, gzip, gunzip } from 'node:zlib'

export const OFFICE_MODULE_ID = '@huanlin/dsh-plugin-better-sidebar-plugin-office'
const OFFICE_ROUTE = '/__easyremote_assets/office-'
const FLAG = '_er'
const VERSION = 'v1'
const TRANSFORM_LIMIT = 64 * 1024 * 1024

const compressBr = promisify(brotliCompress)
const compressGzip = promisify(gzip)
const decompressBr = promisify(brotliDecompress)
const decompressGzip = promisify(gunzip)

const digest = (data) => createHash('sha256').update(data).digest('hex').slice(0, 20)

/** Pick the best encoding the client accepts (Brotli wins when both are offered). */
export function selectEncoding(header = '') {
  const weights = new Map(String(header).toLowerCase().split(',').filter(Boolean).map((part) => {
    const [name, ...params] = part.trim().split(';')
    const q = params.map((p) => /^\s*q\s*=\s*([\d.]+)\s*$/.exec(p)).find(Boolean)
    return [name.trim(), q ? Number(q[1]) : 1]
  }))
  const br = weights.get('br') ?? weights.get('*') ?? 0
  const gz = weights.get('gzip') ?? weights.get('*') ?? 0
  if (br > 0 && br >= gz) return 'br'
  if (gz > 0) return 'gzip'
  return 'identity'
}

/** Remove the cache-busting flag this proxy adds to plugin URLs. */
export function stripOptimizationFlag(url) {
  const at = url.indexOf('?')
  if (at < 0) return url
  const parts = url.slice(at + 1).split('&').filter((part) => !part.startsWith(`${FLAG}=`))
  return url.slice(0, at) + (parts.length ? '?' + parts.join('&') : '')
}

/**
 * Serialized into the browser module: registers lightweight docx/xlsx/pptx
 * viewers and only downloads the real implementation when a document opens.
 */
function registerDeferredOffice(config) {
  window.__ModuleLoader__.load({
    id: config.moduleId,
    factory(require) {
      const React = require('react')
      let pending
      let arrived = false

      function loadOffice() {
        if (!pending) {
          const arrival = arrived ? Promise.resolve() : new Promise((resolve, reject) => {
            const script = document.createElement('script')
            script.src = config.url
            script.async = true
            script.onload = () => { arrived = true; script.remove(); resolve() }
            script.onerror = () => { script.remove(); reject(new Error('Office preview download failed')) }
            document.head.appendChild(script)
          })
          pending = arrival.then(() => require(config.fullModuleId)).catch((error) => {
            pending = undefined
            throw error
          })
        }
        return pending
      }

      function officeViewers(activate = () => {}) {
        return [['docx', 'Word 文档'], ['xlsx', 'Excel 表格'], ['pptx', 'PPT 演示文稿']].map(([id, title]) => ({
          id,
          title: () => title,
          icon: (size) => React.createElement('span', { style: { fontSize: size, lineHeight: 1 }, 'aria-hidden': true }, id === 'docx' ? 'W' : id === 'xlsx' ? 'X' : 'P'),
          exts: [id],
          fetchStrategy: 'mediaUrl',
          component: function DeferredOfficeViewer(props) {
            const [state, setState] = React.useState({ component: null, failed: false })
            const [attempt, setAttempt] = React.useState(0)
            React.useEffect(() => {
              let mounted = true
              setState({ component: null, failed: false })
              loadOffice().then((full) => {
                if (!mounted) return
                const viewer = full.officeViewers().find((item) => item.id === id)
                if (typeof viewer?.component !== 'function') throw new Error('Office viewer is unavailable')
                activate(full)
                setState({ component: viewer.component, failed: false })
              }).catch(() => {
                if (mounted) setState({ component: null, failed: true })
              })
              return () => { mounted = false }
            }, [attempt])
            if (state.component) return React.createElement(state.component, props)
            const style = { padding: '16px', fontSize: '14px' }
            if (state.failed) return React.createElement('div', { style },
              'Office 预览加载失败。',
              React.createElement('button', { type: 'button', onClick: () => setAttempt((value) => value + 1) }, '重试'))
            return React.createElement('div', { style, role: 'status' }, '首次打开正在加载 Office 预览…')
          },
        }))
      }

      function apply(ctx) {
        let active = true
        let activated = false
        const removers = []
        ctx.effect(() => () => { active = false }, 'remote-office: lifetime')
        const activate = (full) => {
          if (!active || activated) return
          for (const remove of removers.splice(0)) remove()
          full.apply(ctx)
          activated = true
        }
        for (const viewer of officeViewers(activate)) {
          ctx.effect(() => {
            const dispose = ctx.betterSidebar.registerFileViewer(viewer)
            let live = true
            const remove = () => { if (live) { live = false; dispose?.() } }
            removers.push(remove)
            return remove
          }, `remote-office: deferred ${viewer.id}`)
        }
      }
      return { inject: ['betterSidebar', 'locale'], apply, officeViewers }
    },
  })
}

/** Build the replacement module source for the deferred Office entry. */
export function makeDeferredOfficeScript(config) {
  return `(${registerDeferredOffice.toString()})(${JSON.stringify(config)});\n`
}

/**
 * Normalize the Office bundle so it can be re-registered under a private module
 * id, and build the stub that replaces it in the first-paint bundle.
 * @param source - the module body exactly as the combined bundle carries it.
 * @returns the prepared module, or null when this build is not the expected shape.
 */
export function prepareOfficeSource(source) {
  const body = source.replace(/\r?\n\/\/# sourceMappingURL=[^\r\n]*(?:\r?\n)?$/, '').trimEnd()
  const escaped = OFFICE_MODULE_ID.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp('(\\bid\\s*:\\s*)(["\x27`])' + escaped + '\\2')
  if (!body.startsWith('window.__ModuleLoader__.load(') || !pattern.test(body.slice(0, 256))) return null
  if (/\brequire\.async\s*\(\s*['"`]\./.test(body)) return null
  const hash = digest(body)
  const fullModuleId = `@easyremote/office-${hash}`
  const url = `${OFFICE_ROUTE}${hash}.js`
  const fullSource = Buffer.from(body.replace(pattern, (_match, prefix) => prefix + JSON.stringify(fullModuleId)))
  return {
    body,
    hash,
    url,
    fullSource,
    stub: makeDeferredOfficeScript({ moduleId: OFFICE_MODULE_ID, fullModuleId, url }),
  }
}

/** Replace the Office module inside a combined bundle with the lightweight stub. */
export function deferOfficeInBundle(source, office) {
  if (!office) return { source, deferred: false }
  const at = source.indexOf(office.body)
  if (at < 0 || source.indexOf(office.body, at + office.body.length) >= 0) return { source, deferred: false }
  return { source: source.slice(0, at) + office.stub + source.slice(at + office.body.length), deferred: true }
}

/** Add (or refresh) the cache-busting flag on every plugin URL inside HTML. */
export function rewritePluginUrls(html, revision) {
  return html.replace(/(^|["'\s(=])((?:\.\/|\/)?plugins\/[^\s"'<>\\]+)/g, (match, prefix, url) => {
    if (url.includes(`${FLAG}=`) || !url.includes('rev=')) return match
    const separator = url.includes('&amp;') ? '&amp;' : '&'
    return `${prefix}${url}${separator}${FLAG}=${revision}`
  })
}

/** Pull the Office entry URL (with its content revision) out of the boot manifest. */
export function officeEntryUrl(html) {
  const at = html.indexOf('__DSH_BOOT__')
  if (at < 0) return null
  const start = html.indexOf('{', at)
  const end = html.lastIndexOf('}', html.indexOf('</script>', at))
  if (start < 0 || end <= start) return null
  try {
    const boot = JSON.parse(html.slice(start, end + 1))
    const row = (boot.entries || []).find((entry) => entry.id === OFFICE_MODULE_ID)
    return row && typeof row.url === 'string' ? row.url : null
  } catch { return null }
}

function classify(pathname, url) {
  if (pathname.startsWith(OFFICE_ROUTE)) return 'office'
  if (['/pair-app', '/', '/index.html'].includes(pathname)) return 'html'
  if (pathname === '/plugins/' || url.startsWith('/plugins/??')) return 'plugin'
  if (/^\/plugins\/.+\/client\.js$/.test(pathname)) return 'plugin'
  if (/^\/assets\/(?:[\w-]+\/)*[\w-]+-[\w-]+\.(?:js|css)$/.test(pathname)) return 'asset'
  return null
}

function publicHeaders(original, body, encoding, mode) {
  const headers = { ...original }
  for (const name of ['content-encoding', 'content-length', 'transfer-encoding', 'etag', 'last-modified', 'content-md5', 'digest']) delete headers[name]
  const vary = new Set(String(headers.vary ?? '').split(',').map((x) => x.trim()).filter(Boolean))
  if (![...vary].some((x) => x.toLowerCase() === 'accept-encoding')) vary.add('Accept-Encoding')
  headers.vary = [...vary].join(', ')
  headers['content-length'] = String(body.length)
  if (encoding !== 'identity') headers['content-encoding'] = encoding
  headers.etag = `"er-${digest(body)}-${encoding}"`
  headers['x-easyremote-assets'] = mode
  return headers
}

async function encode(data, encoding) {
  if (encoding === 'br') return compressBr(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } })
  if (encoding === 'gzip') return compressGzip(data, { level: 6 })
  return data
}

function sendConditional(req, res, entry, conditional = true) {
  const requested = String(req.headers['if-none-match'] ?? '').split(',').map((x) => x.trim().replace(/^W\//, ''))
  if (conditional && (requested.includes('*') || requested.includes(entry.headers.etag))) {
    const headers = { ...entry.headers }
    delete headers['content-length']
    res.writeHead(304, headers)
    res.end()
    return
  }
  res.writeHead(200, entry.headers)
  res.end(req.method === 'HEAD' ? undefined : entry.body)
}

/**
 * @param options.getUpstream - () => { protocol, hostname, port } of the real Host listener.
 * @param options.fetchUpstream - (path, headers) => Promise<{ status, headers, body: Buffer }> used to read one module source.
 * @param options.log - loader logger.
 * @param options.cacheBudget - in-memory cache ceiling in bytes (default 48 MiB).
 */
export function createAssetOptimizer(options) {
  const cacheBudget = options.cacheBudget ?? 48 * 1024 * 1024
  const cache = new Map()
  const officeVersions = new Map()
  let cacheBytes = 0
  let office = null
  let officeSourceUrl = null
  let bootRevision = VERSION

  function remember(key, entry) {
    const previous = cache.get(key)
    if (previous) cacheBytes -= previous.body.length
    cache.delete(key)
    if (entry.body.length > cacheBudget) return
    cache.set(key, entry)
    cacheBytes += entry.body.length
    while (cacheBytes > cacheBudget || cache.size > 48) {
      const first = cache.keys().next().value
      cacheBytes -= cache.get(first).body.length
      cache.delete(first)
    }
  }

  function adoptOffice(source) {
    const prepared = prepareOfficeSource(source)
    if (!prepared) return null
    office = prepared
    officeVersions.set(prepared.url, prepared)
    while (officeVersions.size > 2) officeVersions.delete(officeVersions.keys().next().value)
    bootRevision = `${VERSION}-${digest(prepared.stub)}`
    return prepared
  }

  async function ensureOffice(req) {
    if (office || officeSourceUrl === null) return office
    const url = officeSourceUrl
    officeSourceUrl = null
    try {
      const reply = await options.fetchUpstream(url, req.headers)
      if (reply.status !== 200) return null
      let body = reply.body
      if (reply.headers['content-encoding'] === 'gzip') body = await decompressGzip(body)
      else if (reply.headers['content-encoding'] === 'br') body = await decompressBr(body)
      return adoptOffice(body.toString('utf8'))
    } catch (error) {
      options.log?.warn?.(`easyremote: could not read the Office module: ${String(error?.message ?? error)}`)
      return null
    }
  }

  return {
    /** Exposed for the self-test and status output. */
    get revision() { return bootRevision },
    get deferred() { return office !== null },

    /**
     * Serve a request without contacting the Host, when possible.
     * @returns true when the response was completed here.
     */
    async serveBeforeUpstream(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return false
      const pathname = req.url.split('?')[0]
      if (pathname.startsWith(OFFICE_ROUTE)) {
        const prepared = officeVersions.get(pathname)
        if (!prepared) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          res.end('easyremote: unknown Office asset')
          return true
        }
        const encoding = selectEncoding(req.headers['accept-encoding'])
        const body = await encode(prepared.fullSource, encoding)
        const headers = publicHeaders({
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'public, max-age=31536000, immutable',
        }, body, encoding, 'office-on-demand')
        sendConditional(req, res, { body, headers })
        return true
      }
      const kind = classify(pathname, req.url)
      if (kind === null || kind === 'html') return false
      const key = `${stripOptimizationFlag(req.url)}\n${selectEncoding(req.headers['accept-encoding'])}\n${bootRevision}`
      const hit = cache.get(key)
      if (hit) {
        cache.delete(key)
        cache.set(key, hit)
        sendConditional(req, res, hit)
        return true
      }
      return false
    },

    /**
     * Rewrite one buffered upstream response.
     * @returns true when this proxy sent the response itself.
     */
    async respond(req, res, upRes) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return false
      const kind = classify(req.url.split('?')[0], req.url)
      if (kind === null) return false
      if (upRes.statusCode !== 200) return false
      const type = String(upRes.headers['content-type'] ?? '')
      if (kind === 'html' ? !type.includes('text/html') : !/javascript|text\/css/.test(type)) return false
      if (kind !== 'html' && (upRes.headers['set-cookie'] || /(?:private|no-store)/i.test(String(upRes.headers['cache-control'] ?? '')))) return false
      // Nothing to substitute into a plugin bundle until the Office source is known.
      if (kind !== 'html' && office === null) return false

      const chunks = []
      let size = 0
      for await (const chunk of upRes) {
        size += chunk.length
        if (size > TRANSFORM_LIMIT) {
          res.destroy()
          return true
        }
        chunks.push(chunk)
      }
      let data = Buffer.concat(chunks)
      if (upRes.headers['content-encoding'] === 'gzip') data = await decompressGzip(data)
      else if (upRes.headers['content-encoding'] === 'br') data = await decompressBr(data)
      if (data.length > TRANSFORM_LIMIT) {
        res.destroy()
        return true
      }

      let mode = 'compressed'
      if (kind === 'html') {
        const text = data.toString('utf8')
        const url = officeEntryUrl(text)
        if (url !== null && office === null && officeSourceUrl === null) {
          officeSourceUrl = url
          await ensureOffice(req)
        }
        data = Buffer.from(rewritePluginUrls(text, bootRevision))
        mode = office === null ? 'compressed-shell' : 'deferred-office-shell'
      } else if (kind === 'plugin') {
        const result = deferOfficeInBundle(data.toString('utf8'), office)
        data = Buffer.from(result.source)
        if (result.deferred) mode = 'office-deferred'
      }

      const encoding = selectEncoding(req.headers['accept-encoding'])
      const body = await encode(data, encoding)
      const headers = publicHeaders(upRes.headers, body, encoding, mode)
      if (kind === 'html') {
        headers['cache-control'] = 'no-store'
        delete headers.etag
        res.writeHead(200, headers)
        res.end(req.method === 'HEAD' ? undefined : body)
        return true
      }
      if (kind === 'asset' || /[?&]rev=/.test(req.url)) headers['cache-control'] = 'public, max-age=31536000, immutable'
      remember(`${stripOptimizationFlag(req.url)}\n${encoding}\n${bootRevision}`, { body, headers })
      sendConditional(req, res, { body, headers })
      return true
    },
  }
}
