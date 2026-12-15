/**
 * dsh-easyremote — Client half (loaded through window.__ModuleLoader__).
 *
 * 1. Settings -> "EasyTier 远程访问": shows the EasyTier address, a QR for the
 *    official token login URL and a QR for the bare address.
 * 2. Desktop windows only: re-runs the official remote-connection Client
 *    plugin's apply() with `dshDesktop` temporarily removed, so the stock
 *    "远程连接" settings page (login link, QR invitation, pairing approvals,
 *    devices) also appears in the Desktop window. The official bundle is used
 *    unmodified; `dshDesktop` is restored immediately after the call.
 */
window.__ModuleLoader__.load({
  id: 'dsh-easyremote',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useMemo, useRef } = React

    /*__QRCODEGEN__*/

    const statusUrl = () => new URL('easyremote/api/status', document.baseURI).href

    // Tiny external store so the panel can show whether the official page was enabled.
    let officialState = { status: 'pending', mode: null, error: null }
    const officialWaiters = new Set()
    function setOfficialState(next) {
      officialState = next
      for (const notify of [...officialWaiters]) notify()
    }
    function subscribeOfficial(notify) {
      officialWaiters.add(notify)
      return () => officialWaiters.delete(notify)
    }
    const getOfficialState = () => officialState

    const css = [
      '.er-root{display:flex;flex-direction:column;gap:14px;padding:0 24px 28px;max-width:720px;box-sizing:border-box;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary,inherit)}',
      '.er-head{display:flex;flex-direction:column;gap:6px}',
      '.er-title{margin:0;font-size:16px;line-height:24px;font-weight:600}',
      '.er-sub{margin:0;color:var(--dsw-alias-label-secondary,#888);font-size:12px;line-height:18px}',
      '.er-card{border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35));border-radius:12px;padding:14px 16px;display:flex;flex-direction:column;gap:10px;min-width:0}',
      '.er-cardHead{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.er-cardTitle{font-weight:600;font-size:13px}',
      '.er-badge{font-size:11px;line-height:16px;padding:1px 8px;border-radius:8px;border:.5px solid currentColor}',
      '.er-badge.ok{color:#2e7d32}',
      '.er-badge.wait{color:#b26a00}',
      '.er-badge.err{color:#c62828}',
      '.er-muted{color:var(--dsw-alias-label-secondary,#888);font-size:12px}',
      '.er-err{color:#c62828;font-size:12px;word-break:break-word}',
      '.er-urlRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.er-url{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:12px;word-break:break-all;background:rgba(128,128,128,.12);padding:4px 8px;border-radius:6px;flex:1 1 260px;min-width:0}',
      '.er-btn{cursor:pointer;font:inherit;font-size:12px;line-height:18px;padding:4px 10px;border-radius:7px;border:.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.5));background:transparent;color:inherit;white-space:nowrap}',
      '.er-btn:hover{background:rgba(128,128,128,.12)}',
      '.er-btn:disabled{opacity:.5;cursor:default}',
      '.er-btn.primary{border-color:transparent;background:#1976d2;color:#fff}',
      '.er-btn.primary:hover{background:#1565c0}',
      '.er-cand{cursor:pointer;font:inherit;font-size:11px;line-height:16px;padding:2px 8px;border-radius:10px;border:.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.45));background:transparent;color:inherit}',
      '.er-cand:hover{background:rgba(128,128,128,.12)}',
      '.er-tabs{display:flex;gap:6px}',
      '.er-tab{cursor:pointer;font:inherit;font-size:12px;line-height:18px;padding:3px 10px;border-radius:14px;border:.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.5));background:transparent;color:inherit}',
      '.er-tab.active{background:rgba(128,128,128,.18);border-color:transparent;font-weight:600}',
      '.er-qr{align-self:flex-start;padding:10px;border-radius:10px;background:#fff;box-shadow:0 0 0 .5px rgba(0,0,0,.12)}',
      '.er-qr svg{display:block}',
      '.er-input{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11px;line-height:16px;padding:5px 8px;border-radius:6px;border:.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.45));background:transparent;color:inherit;width:100%;box-sizing:border-box}',
      '.er-warn{font-size:12px;line-height:18px;color:#b26a00}',
      '.er-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.er-devRow{display:flex;align-items:center;gap:10px;flex-wrap:wrap;border-top:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));padding-top:8px}',
      '.er-devRow:first-of-type{border-top:0;padding-top:0}',
      '.er-devMain{display:flex;flex-direction:column;gap:2px;min-width:180px;flex:1 1 200px}',
      '.er-devName{font-size:12px;font-weight:600;line-height:18px;word-break:break-word}',
      '.er-code{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);letter-spacing:1px;font-size:13px}',
      '.er-spacer{flex:1}',
    ].join('')

    /** Services the panel reaches through the running client context (filled by apply). */
    const clientServices = { remoteConnection: null, deviceHub: null }

    function describeError(error) {
      if (!error) return 'unknown error'
      return String(error.message || error)
    }

    /** Raster the vendored qrcodegen QR into one SVG path. */
    function QrCode({ text, size }) {
      return useMemo(() => {
        if (!text) return null
        let qr
        try {
          qr = qrcodegen.QrCode.encodeText(String(text), qrcodegen.QrCode.Ecc.MEDIUM)
        } catch (error) {
          return h('div', { className: 'er-err' }, '二维码生成失败：' + describeError(error))
        }
        const quiet = 4
        const total = qr.size + quiet * 2
        let d = ''
        for (let y = 0; y < qr.size; y++) {
          for (let x = 0; x < qr.size; x++) {
            if (qr.getModule(x, y)) d += 'M' + (x + quiet) + ',' + (y + quiet) + 'h1v1h-1z'
          }
        }
        return h('svg', {
          viewBox: '0 0 ' + total + ' ' + total,
          width: size || 208,
          height: size || 208,
          role: 'img',
          'aria-label': '二维码',
          shapeRendering: 'crispEdges',
        },
        h('rect', { width: total, height: total, fill: '#ffffff' }),
        h('path', { d, fill: '#000000' }))
      }, [text, size])
    }

    function phaseLabel(phase) {
      if (phase === 'listening') return ['运行中', 'ok']
      if (phase === 'waiting') return ['等待 EasyTier 网卡', 'wait']
      if (phase === 'starting') return ['启动中', 'wait']
      if (phase === 'disabled') return ['已停用', 'err']
      return ['启动失败', 'err']
    }

    function remoteErrorText(result, fallback) {
      if (result && result.error) return String(result.error.message || result.error.code || fallback)
      return fallback
    }

    function formatPairingCode(code) {
      const text = String(code || '')
      return text.length === 8 ? text.slice(0, 4) + ' ' + text.slice(4) : text
    }

    function normalizeDeviceName(name) {
      return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ')
    }

    function hubBrowserLabel(device) {
      if (!device || !device.browser) return ''
      return device.browser.name + (device.browser.version ? ' ' + device.browser.version : '')
    }

    function hubDeviceDisplay(device) {
      if (!device) return '未命名设备'
      const browser = hubBrowserLabel(device)
      if (device.model) return String(device.model)
      if (browser && device.platform) return browser + ' / ' + device.platform
      if (browser) return browser
      if (device.platform) return String(device.platform)
      return String(device.kind || '未命名设备')
    }

    function hubDeviceStatus(device) {
      const states = Array.isArray(device && device.states) ? device.states : []
      if (states.some((state) => state.source === 'dsh/gateway' && state.status === 'live')) return '在线'
      const admission = states.find((state) => state.source === 'dsh/admission')
      if (admission?.status === 'pending') return '配对中'
      if (admission?.status === 'preparing') return '准备中'
      if (states.length > 0 && states.every((state) => state.source === 'dsh/gateway' && state.status === 'disconnected')) return '离线'
      return ''
    }

    function copyText(text) {
      const value = String(text)
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        return navigator.clipboard.writeText(value).catch(() => legacyCopy(value))
      }
      return Promise.resolve(legacyCopy(value))
    }

    function legacyCopy(value) {
      try {
        const area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.top = '-1000px'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        document.execCommand('copy')
        area.remove()
      } catch { /* nothing else to try */ }
    }

    function EasyRemoteSection() {
      const [state, setState] = useState(null)
      const [failure, setFailure] = useState('')
      const [busy, setBusy] = useState(false)
      const [copied, setCopied] = useState('')
      const [tab, setTab] = useState('login')
      const [draft, setDraft] = useState(null)
      const [saving, setSaving] = useState(false)
      const [saveMsg, setSaveMsg] = useState(null)
      const [pairing, setPairing] = useState({ available: false, requests: [], error: null })
      const [pairingBusy, setPairingBusy] = useState(null)
      const [pairingMsg, setPairingMsg] = useState(null)
      const [book, setBook] = useState({ devices: [], error: null })
      const [hub, setHub] = useState({ status: 'loading', devices: [], currentDeviceId: null, error: null })
      const [deviceBusy, setDeviceBusy] = useState(null)
      const [deviceMsg, setDeviceMsg] = useState(null)
      const [newDeviceName, setNewDeviceName] = useState('')
      const official = React.useSyncExternalStore(subscribeOfficial, getOfficialState, getOfficialState)
      const alive = useRef(true)
      const copyTimer = useRef(null)

      const load = useCallback(async () => {
        setBusy(true)
        try {
          const res = await fetch(statusUrl(), {
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { accept: 'application/json' },
          })
          if (!res.ok) throw new Error('HTTP ' + res.status)
          const json = await res.json()
          if (!alive.current) return
          setState(json)
          setFailure('')
        } catch (error) {
          if (alive.current) setFailure(describeError(error))
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [])

      useEffect(() => {
        alive.current = true
        void load()
        const timer = setInterval(() => { void load() }, 8000)
        return () => {
          alive.current = false
          clearInterval(timer)
          if (copyTimer.current) clearTimeout(copyTimer.current)
        }
      }, [load])

      const copy = useCallback(async (kind, text) => {
        if (!text) return
        await copyText(text)
        setCopied(kind)
        if (copyTimer.current) clearTimeout(copyTimer.current)
        copyTimer.current = setTimeout(() => { setCopied((current) => current === kind ? '' : current) }, 1600)
      }, [])

      const postConfig = useCallback(async (payload, okText) => {
        setSaving(true)
        setSaveMsg(null)
        try {
          const res = await fetch(new URL('easyremote/api/config', document.baseURI), {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(payload),
          })
          const json = await res.json().catch(() => ({}))
          if (!res.ok || json.ok !== true) throw new Error(json.error || ('HTTP ' + res.status))
          setSaveMsg({ kind: 'ok', text: okText })
          setDraft(null)
          setTimeout(() => { if (alive.current) void load() }, 500)
        } catch (error) {
          setSaveMsg({ kind: 'err', text: '保存失败：' + describeError(error) })
        } finally {
          if (alive.current) setSaving(false)
        }
      }, [load])

      const saveAddress = useCallback(() => {
        const value = (draft === null ? (state ? (state.savedAddress || state.address || '') : '') : draft).trim()
        if (value === '') { setSaveMsg({ kind: 'err', text: '请填写 EasyTier 分配给本机的 IPv4 地址' }); return }
        void postConfig({ address: value }, '地址已保存，正在按新地址重启监听…')
      }, [draft, state, postConfig])

      const loadPairing = useCallback(async () => {
        const rc = clientServices.remoteConnection
        if (!rc) { setPairing({ available: false, requests: [], error: null }); return }
        try {
          const result = await rc.pairingRequests(new AbortController().signal)
          if (result && result.ok) {
            setPairing({
              available: true,
              requests: Array.isArray(result.value && result.value.requests) ? result.value.requests : [],
              error: null,
            })
          } else {
            setPairing({ available: false, requests: [], error: remoteErrorText(result, '审批接口不可用') })
          }
        } catch (error) {
          setPairing({ available: false, requests: [], error: describeError(error) })
        }
      }, [])

      const loadDevices = useCallback(async () => {
        try {
          const res = await fetch(new URL('easyremote/api/devices', document.baseURI), {
            credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' },
          })
          if (!res.ok) throw new Error('HTTP ' + res.status)
          const json = await res.json()
          if (json && json.ok === true) setBook({ devices: Array.isArray(json.devices) ? json.devices : [], error: null })
          else setBook((prev) => ({ ...prev, error: '设备簿返回了异常结果' }))
        } catch (error) {
          setBook((prev) => ({ ...prev, error: describeError(error) }))
        }
        const dh = clientServices.deviceHub
        if (!dh) { setHub({ status: 'unavailable', devices: [], currentDeviceId: null, error: null }); return }
        try {
          const result = await dh.list(new AbortController().signal)
          if (result && result.ok) {
            setHub({
              status: 'ok',
              devices: Array.isArray(result.value.devices) ? result.value.devices : [],
              currentDeviceId: result.value.currentDeviceId || null,
              error: null,
            })
          } else {
            setHub({ status: 'error', devices: [], currentDeviceId: null, error: remoteErrorText(result, 'device hub unavailable') })
          }
        } catch (error) {
          setHub({ status: 'error', devices: [], currentDeviceId: null, error: describeError(error) })
        }
      }, [])

      useEffect(() => {
        let gone = false
        let pairTimer = null
        const tickPair = () => {
          void loadPairing().finally(() => { if (!gone) pairTimer = setTimeout(tickPair, 2500) })
        }
        tickPair()
        void loadDevices()
        const deviceTimer = setInterval(() => { if (!gone) void loadDevices() }, 6000)
        return () => {
          gone = true
          if (pairTimer !== null) clearTimeout(pairTimer)
          clearInterval(deviceTimer)
        }
      }, [loadPairing, loadDevices])

      const decidePairing = useCallback(async (id, decision) => {
        const rc = clientServices.remoteConnection
        if (!rc) return
        setPairingBusy(id)
        setPairingMsg(null)
        try {
          const result = await rc.decidePairing(id, decision, new AbortController().signal)
          if (result && result.ok) {
            const outcome = result.value
            setPairingMsg({
              kind: outcome === 'approved' || outcome === 'denied' ? 'muted' : 'err',
              text: outcome === 'approved' ? '已批准，对方设备会自动登录。' : outcome === 'denied' ? '已拒绝该申请。' : '该申请已失效（已取消、过期或已被处理）。',
            })
            setPairing((prev) => ({ ...prev, requests: prev.requests.filter((item) => item.id !== id) }))
          } else {
            setPairingMsg({ kind: 'err', text: '审批失败：' + remoteErrorText(result, '未知错误') })
          }
        } catch (error) {
          setPairingMsg({ kind: 'err', text: '审批失败：' + describeError(error) })
        } finally {
          setPairingBusy(null)
        }
      }, [])

      const deviceAction = useCallback(async (payload, okText) => {
        setDeviceBusy(payload.action)
        setDeviceMsg(null)
        try {
          const res = await fetch(new URL('easyremote/api/devices', document.baseURI), {
            method: 'POST', credentials: 'same-origin', cache: 'no-store',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(payload),
          })
          const json = await res.json().catch(() => ({}))
          if (!res.ok || json.ok !== true) throw new Error(json.error || ('HTTP ' + res.status))
          if (Array.isArray(json.devices)) setBook({ devices: json.devices, error: null })
          setDeviceMsg({ kind: 'muted', text: typeof okText === 'function' ? okText(json) : okText })
        } catch (error) {
          setDeviceMsg({ kind: 'err', text: '操作失败：' + describeError(error) })
        } finally {
          setDeviceBusy(null)
        }
      }, [])

      const saveHubDevice = useCallback((device) => {
        void deviceAction({
          action: 'save-hub',
          device: {
            id: device.id,
            name: hubDeviceDisplay(device),
            kind: device.kind,
            model: device.model,
            platform: device.platform,
            browser: hubBrowserLabel(device) || undefined,
            lastLoginAt: device.lastLoginAt,
          },
        }, (json) => (json.merged ? '已合并到已保存的设备。' : '设备已保存到插件设备簿。'))
      }, [deviceAction])

      const addManualDevice = useCallback(() => {
        const name = newDeviceName.trim()
        if (name === '') { setDeviceMsg({ kind: 'err', text: '请输入设备名称' }); return }
        void deviceAction({ action: 'add', name }, '已添加设备：' + name)
        setNewDeviceName('')
      }, [newDeviceName, deviceAction])

      if (state === null) {
        return h('section', { className: 'er-root' },
          h('style', null, css),
          h('div', { className: 'er-head' },
            h('h2', { className: 'er-title' }, 'EasyTier 远程访问'),
            h('p', { className: 'er-sub' }, '通过 EasyTier 虚拟网卡访问本机桌面端 DSH。'),
          ),
          failure
            ? h('div', { className: 'er-err' }, '读取状态失败：' + failure)
            : h('div', { className: 'er-muted' }, '正在读取状态…'))
      }

      const base = state.baseUrl || ''
      const login = state.loginUrl || ''
      const [badgeText, badgeTone] = phaseLabel(state.phase)
      const qrText = tab === 'login' ? login : base
      const shownDraft = draft === null ? (state.savedAddress || state.address || '') : draft
      const candidates = Array.isArray(state.candidates)
        ? state.candidates.filter((item) => item.address !== state.address && item.address !== state.savedAddress)
        : []
      const portLine = [
        state.httpPort ? 'HTTP ' + state.httpPort : null,
        state.httpsPort ? 'HTTPS ' + state.httpsPort : null,
      ].filter(Boolean).join(' · ')
      const duplicateCount = (() => {
        const counts = new Map()
        for (const item of book.devices) {
          const key = normalizeDeviceName(item.name)
          counts.set(key, (counts.get(key) || 0) + 1)
        }
        let extra = 0
        for (const count of counts.values()) if (count > 1) extra += count - 1
        return extra
      })()

      return h('section', { className: 'er-root' },
        h('style', null, css),
        h('div', { className: 'er-head' },
          h('h2', { className: 'er-title' }, 'EasyTier 远程访问'),
          h('p', { className: 'er-sub' }, '把本机桌面端 DSH 发布到 EasyTier 虚拟网卡地址（只监听该网卡）。手机连接同一个 EasyTier 网络后，扫码或打开链接即可。'),
        ),
        h('div', { className: 'er-card' },
          h('div', { className: 'er-cardHead' },
            h('span', { className: 'er-badge ' + badgeTone }, badgeText),
            h('span', { className: 'er-muted' },
              state.address
                ? (state.interfaceName || 'manual') + ' · ' + state.address + (portLine ? ' · ' + portLine : '')
                : '未设置地址'),
            h('span', { className: 'er-spacer' }),
            h('button', {
              type: 'button', className: 'er-btn', onClick: () => { void load() }, disabled: busy,
            }, busy ? '刷新中…' : '刷新状态')),
          state.upstream ? h('div', { className: 'er-muted' }, '上游：' + state.upstream) : null,
          state.optimize
            ? h('div', { className: 'er-muted' },
              '首屏优化：' + (state.optimize.enabled
                ? (state.optimize.officeDeferred
                  ? 'Office 预览按需加载 + Brotli/gzip 压缩'
                  : '压缩已开启，Office 模块待首屏请求后接管')
                : '已关闭（optimize: false）'))
            : null,
          state.error ? h('div', { className: 'er-err' }, '错误：' + state.error) : null,
          failure ? h('div', { className: 'er-err' }, '刷新失败：' + failure) : null,
          state.phase === 'waiting'
            ? h('div', { className: 'er-warn' }, '未找到 EasyTier 网卡，或保存的地址当前不在本机网卡上。请在下方填入本机 EasyTier 的 IPv4 地址并保存；插件每 3 秒重试。')
            : null,
        ),
        h('div', { className: 'er-card' },
          h('div', { className: 'er-cardTitle' }, '本机 EasyTier 地址'),
          h('div', { className: 'er-muted' }, '填这台电脑在 EasyTier 里的 IPv4 地址（例如 10.x.x.x）。插件只在这个地址上监听；换一台设备时也只需要改这里。端口由插件自动分配并固化保存。'),
          h('div', { className: 'er-row' },
            h('input', {
              className: 'er-input', value: shownDraft, placeholder: 'EasyTier 本机 IPv4 地址',
              'aria-label': 'EasyTier 本机 IPv4 地址', style: { maxWidth: '260px', flex: '1 1 200px' },
              onChange: (event) => setDraft(event.target.value),
              onKeyDown: (event) => { if (event.key === 'Enter') saveAddress() },
            }),
            h('button', { type: 'button', className: 'er-btn primary', disabled: saving, onClick: saveAddress },
              saving ? '保存中…' : '保存地址'),
            state.savedAddress
              ? h('button', {
                type: 'button', className: 'er-btn', disabled: saving,
                onClick: () => { void postConfig({ address: null }, '已清除保存的地址，恢复自动探测') },
              }, '恢复自动探测')
              : null),
          state.savedAddress
            ? h('div', { className: 'er-muted' }, '当前来源：已保存的地址')
            : state.addressSource === 'auto'
              ? h('div', { className: 'er-muted' }, '当前来源：自动探测（' + (state.interfacePrefix || 'et_') + '* 网卡）→ ' + (state.detectedAddress || '—'))
              : null,
          candidates.length > 0
            ? h('div', { className: 'er-row' },
              h('span', { className: 'er-muted' }, '本机其他地址：'),
              candidates.slice(0, 12).map((item) => h('button', {
                key: item.name + '|' + item.address, type: 'button', className: 'er-cand', title: item.name,
                onClick: () => setDraft(item.address),
              }, item.name + ' · ' + item.address)))
            : null,
          h('div', { className: 'er-row' },
            h('button', {
              type: 'button', className: 'er-btn', disabled: saving,
              title: '保留端口通常不变；仅当端口被占用时使用',
              onClick: () => { void postConfig({ reassignPorts: true }, '已重新分配端口，正在重启监听…') },
            }, '重新分配端口'),
            h('span', { className: 'er-muted' }, '端口固化在 state.json，重启后不会改变。')),
          saveMsg ? h('div', { className: saveMsg.kind === 'err' ? 'er-err' : 'er-muted' }, saveMsg.text) : null,
        ),
        base
          ? h('div', { className: 'er-card' },
            h('div', { className: 'er-cardTitle' }, '访问地址'),
            h('div', { className: 'er-urlRow' },
              h('code', { className: 'er-url' }, base + '/'),
              h('button', { type: 'button', className: 'er-btn', onClick: () => { void copy('base', base + '/') } },
                copied === 'base' ? '已复制' : '复制地址')),
            h('div', { className: 'er-muted' }, '在手机浏览器打开这个地址。未登录时会看到 DSH 的登录页，可以粘贴登录链接里的 token，或使用设备配对。'),
            state.httpBaseUrl && state.httpBaseUrl !== base
              ? h('div', { className: 'er-urlRow' },
                h('span', { className: 'er-muted' }, '备用 HTTP'),
                h('code', { className: 'er-url' }, state.httpBaseUrl + '/'),
                h('button', { type: 'button', className: 'er-btn', onClick: () => { void copy('base-http', state.httpBaseUrl + '/') } },
                  copied === 'base-http' ? '已复制' : '复制'))
              : null,
            state.httpsBaseUrl
              ? h('div', { className: 'er-muted' }, 'HTTPS 用插件自己生成并保存在本机的自签证书（SAN = 这个 IP）。手机首次打开会提示“不安全/证书无效”，在浏览器里选择“高级 → 继续前往”即可，之后传输全程加密。')
              : null,
          )
          : null,
        base
          ? h('div', { className: 'er-card' },
            h('div', { className: 'er-cardTitle' }, '扫码直达'),
            h('div', { className: 'er-tabs' },
              h('button', {
                type: 'button', className: 'er-tab' + (tab === 'login' ? ' active' : ''),
                onClick: () => setTab('login'),
              }, '登录二维码'),
              h('button', {
                type: 'button', className: 'er-tab' + (tab === 'address' ? ' active' : ''),
                onClick: () => setTab('address'),
              }, '地址二维码')),
            qrText
              ? h('div', { className: 'er-qr' }, h(QrCode, { text: qrText, size: 208 }))
              : h('div', { className: 'er-warn' },
                tab === 'login'
                  ? '暂时没有拿到登录链接：官方 Token 登录入口还没有发布（可能 Host 仍在启动）。稍后刷新，或改用地址二维码。'
                  : '地址暂不可用。'),
            tab === 'login' && login
              ? h(React.Fragment, null,
                h('div', { className: 'er-urlRow' },
                  h('input', {
                    className: 'er-input', readOnly: true, value: login,
                    'aria-label': '登录链接', onFocus: (event) => event.target.select(),
                  }),
                  h('button', { type: 'button', className: 'er-btn', onClick: () => { void copy('login', login) } },
                    copied === 'login' ? '已复制' : '复制链接')),
                h('div', { className: 'er-warn' },
                  '登录链接内置本机启动 Token（等同 owner 凭据，Host 重启前有效）；扫码登录成功后手机会保存长期 Cookie（默认约 30 天），桌面端重启、端口变化后无需重新扫码。只给自己的手机扫，不要外发或截图给别人。'))
              : null,
            h('div', { className: 'er-muted' }, '同一 Wi-Fi 下不能访问此地址；手机需先连上 EasyTier，并与本机处于同一虚拟网络。'),
          )
          : null,
        h('div', { className: 'er-card' },
          h('div', { className: 'er-cardTitle' }, '配对申请（远程请求设备匹配）'),
          h('div', { className: 'er-muted' },
            '另一台设备打开本页面的 HTTPS 地址，在登录页点「申请设备配对」，它会显示一个 8 位配对码。这里核对同一个配对码后点「批准」，对方设备会自动登录（无需扫码、无需粘贴 token）。官方「设置 → 远程连接」页里也能审批同一批申请。'),
          pairing.error ? h('div', { className: 'er-err' }, '读取配对申请失败：' + pairing.error) : null,
          pairing.requests.length === 0
            ? (pairing.available
              ? h('div', { className: 'er-muted' }, '当前没有待审批的申请。另一台设备申请后会出现在这里。')
              : (pairing.error ? null : h('div', { className: 'er-muted' }, '正在连接审批通道…')))
            : pairing.requests.map((request) => h('div', { className: 'er-devRow', key: request.id },
              h('div', { className: 'er-devMain' },
                h('div', { className: 'er-devName' }, '配对码 ', h('span', { className: 'er-code' }, formatPairingCode(request.code))),
                h('div', { className: 'er-muted' }, '来源 IP ' + (request.sourceIp || '未知') + (request.authority ? ' · ' + request.authority : '')),
              ),
              h('button', {
                type: 'button', className: 'er-btn primary', disabled: pairingBusy === request.id,
                onClick: () => { void decidePairing(request.id, 'allow') },
              }, pairingBusy === request.id ? '处理中…' : '批准'),
              h('button', {
                type: 'button', className: 'er-btn', disabled: pairingBusy === request.id,
                onClick: () => { void decidePairing(request.id, 'deny') },
              }, '拒绝'),
            )),
          pairingMsg ? h('div', { className: pairingMsg.kind === 'err' ? 'er-err' : 'er-muted' }, pairingMsg.text) : null,
          h('div', { className: 'er-muted' }, '配对码有效期约 5 分钟，以对方申请页面的倒计时为准；过期后重新申请即可。'),
        ),
        h('div', { className: 'er-card' },
          h('div', { className: 'er-cardTitle' }, '设备管理'),
          h('div', { className: 'er-muted' },
            '下面列出 DSH 当前设备目录里的设备（在线/离线/配对中）。把想记住的设备点「保存设备」写进插件自己的设备簿；同一台 DSH 设备再次出现只更新、不重复。手动添加同名的设备后，可用「合并重复设备」把它们并成一条。'),
          hub.status === 'ok'
            ? h('div', { className: 'er-muted' }, 'DSH 设备目录：' + hub.devices.length + ' 台')
            : hub.status === 'error'
              ? h('div', { className: 'er-err' }, '读取 DSH 设备目录失败：' + (hub.error || '未知错误'))
              : hub.status === 'unavailable'
                ? h('div', { className: 'er-muted' }, 'DSH 设备目录暂不可用（等待客户端设备服务就绪）…')
                : h('div', { className: 'er-muted' }, '正在读取 DSH 设备目录…'),
          hub.status === 'ok' && hub.devices.length === 0
            ? h('div', { className: 'er-muted' }, 'DSH 设备目录为空。')
            : null,
          hub.status === 'ok'
            ? hub.devices.map((device) => {
              const display = hubDeviceDisplay(device)
              // Only an explicit hub-id link counts as saved: another hub row with
              // the same display name still offers「保存设备」, and saving it merges
              // into the same book record (adding this hub id) on the Host side.
              const saved = book.devices.some((item) => (item.hubIds || []).includes(device.id))
              const status = hubDeviceStatus(device)
              const parts = [
                status, device.kind, device.platform, hubBrowserLabel(device),
                device.lastLoginAt ? '最近登录 ' + new Date(device.lastLoginAt).toLocaleString('zh-CN') : null,
              ].filter(Boolean)
              return h('div', { className: 'er-devRow', key: device.id },
                h('div', { className: 'er-devMain' },
                  h('div', { className: 'er-devName' }, display + (hub.currentDeviceId === device.id ? '（当前设备）' : '')),
                  h('div', { className: 'er-muted' }, parts.join(' · ') || '无更多信息'),
                ),
                saved
                  ? h('span', { className: 'er-badge ok' }, '已保存')
                  : h('button', {
                    type: 'button', className: 'er-btn primary', disabled: deviceBusy === 'save-hub',
                    onClick: () => { saveHubDevice(device) },
                  }, '保存设备'),
              )
            })
            : null,
          h('div', { className: 'er-cardHead' },
            h('div', { className: 'er-cardTitle' }, '插件设备簿（' + book.devices.length + ' 台）'),
            h('span', { className: 'er-spacer' }),
            h('button', {
              type: 'button', className: 'er-btn', disabled: deviceBusy === 'merge' || duplicateCount === 0,
              title: '把同名 / 同一 DSH 设备的多条记录合并成一条',
              onClick: () => {
                void deviceAction({ action: 'merge' }, (json) => (json.merged > 0 ? '已合并 ' + json.merged + ' 条重复设备。' : '没有发现重复设备。'))
              },
            }, '合并重复设备' + (duplicateCount ? '（' + duplicateCount + '）' : '')),
          ),
          book.error ? h('div', { className: 'er-err' }, '读取插件设备簿失败：' + book.error) : null,
          book.devices.length === 0
            ? h('div', { className: 'er-muted' }, '设备簿为空。可以从上面的 DSH 设备目录保存，或在下面手动添加。')
            : book.devices.map((item) => h('div', { className: 'er-devRow', key: item.id },
              h('div', { className: 'er-devMain' },
                h('div', { className: 'er-devName' }, item.name),
                h('div', { className: 'er-muted' },
                  [item.note, item.kind, item.model, item.platform, item.browser,
                    item.lastLoginAt ? '最近登录 ' + new Date(item.lastLoginAt).toLocaleString('zh-CN') : null].filter(Boolean).join(' · ') || '手动添加'),
              ),
              h('button', {
                type: 'button', className: 'er-btn', disabled: deviceBusy === 'remove',
                onClick: () => { void deviceAction({ action: 'remove', id: item.id }, '已移除设备。') },
              }, '移除'),
            )),
          h('div', { className: 'er-row' },
            h('input', {
              className: 'er-input', value: newDeviceName,
              placeholder: '手动添加设备名称（例如 我的手机）', 'aria-label': '新设备名称',
              style: { maxWidth: '300px', flex: '1 1 220px' },
              onChange: (event) => setNewDeviceName(event.target.value),
              onKeyDown: (event) => { if (event.key === 'Enter') addManualDevice() },
            }),
            h('button', {
              type: 'button', className: 'er-btn',
              disabled: deviceBusy === 'add' || newDeviceName.trim() === '',
              onClick: addManualDevice,
            }, '添加设备'),
          ),
          deviceMsg ? h('div', { className: deviceMsg.kind === 'err' ? 'er-err' : 'er-muted' }, deviceMsg.text) : null,
        ),
        h('div', { className: 'er-card' },
          h('div', { className: 'er-cardTitle' }, '官方「远程连接」'),
          h('div', { className: 'er-muted' },
            '桌面窗口里原本隐藏了 DSH 自带的「设置 → 远程连接」页（登录链接、二维码邀请、配对审批、设备管理）。本插件在桌面窗口里临时绕过 dshDesktop 检查，用官方客户端代码原样再挂载一次该设置页；不会修改 app.asar。'),
          official.status === 'ok'
            ? h('div', { className: 'er-muted' },
              official.mode === 'already' ? '非桌面窗口：官方远程连接页本来就可直接用。' : '已启用：设置导航里应出现官方「远程连接」页。')
            : official.status === 'error'
              ? h('div', { className: 'er-err' }, '官方页启用失败：' + (official.error || '未知原因'))
              : h('div', { className: 'er-muted' }, '正在启用官方远程连接页…'),
        ),
      )
    }

    const OFFICIAL_CLIENT_ID = '@deepseek-ai/dsh-client-remote-connection'

    /**
     * A global-object view without `dshDesktop`; `'dshDesktop' in view` is false.
     * The proxy target is a fresh extensible object: a Proxy whose target is the
     * real global cannot hide a non-configurable property (invariant).
     */
    function desktoplessGlobal() {
      return new Proxy({}, {
        has(_target, prop) { return prop === 'dshDesktop' ? false : Reflect.has(globalThis, prop) },
        get(_target, prop) { return prop === 'dshDesktop' ? undefined : Reflect.get(globalThis, prop, globalThis) },
        set(_target, prop, value) { return Reflect.set(globalThis, prop, value, globalThis) },
      })
    }

    /**
     * Re-run the official remote-connection Client apply() so the Desktop
     * window gets the stock settings page.
     *
     * `dshDesktop` is a non-configurable, non-writable global in the Desktop
     * page, so it cannot be deleted. Instead the already-shipped official
     * client bundle is evaluated once more in a function scope whose
     * `globalThis` parameter hides `dshDesktop`; its registration is captured
     * (not registered twice) and its factory is materialized with the module
     * system's own require. The resulting exports' apply() sees no dshDesktop
     * and registers the real page. Its first step, ctx.remote.$mount(...),
     * already ran during the original apply, so $mount is temporarily a no-op
     * on the remote service for that one call and restored afterwards.
     */
    async function enableOfficialRemoteConnection(ctx) {
      if (!('dshDesktop' in globalThis)) return { ok: true, mode: 'already' }
      const modules = typeof ctx.get === 'function' ? ctx.get('modules') : undefined
      if (!modules || typeof modules.import !== 'function' || !modules.manifest) {
        return { ok: false, error: 'client module system (ctx.get("modules")) is unavailable' }
      }
      let source
      try {
        const row = Array.isArray(modules.manifest.modules)
          ? modules.manifest.modules.find((m) => m.id === OFFICIAL_CLIENT_ID)
          : undefined
        if (!row || typeof row.url !== 'string') throw new Error('official client row is absent from the boot manifest')
        const response = await fetch(new URL(row.url, document.baseURI), { credentials: 'same-origin', cache: 'no-store' })
        if (!response.ok) throw new Error('HTTP ' + response.status)
        source = await response.text()
      } catch (error) {
        return { ok: false, error: 'could not fetch the official bundle source: ' + describeError(error) }
      }

      let officialExports
      try {
        const registry = window.__ModuleLoader__
        if (!registry || typeof registry.load !== 'function') throw new Error('window.__ModuleLoader__ is unavailable')
        const originalLoad = registry.load
        const captured = []
        registry.load = (registration) => { captured.push(registration) }
        try {
          // `globalThis` is a parameter of this wrapper, so the bundle's factory
          // closure resolves the identifier to the desktop-less view.
          const evaluate = new Function('window', 'globalThis', source + '\n//# sourceURL=dsh-easyremote-official-remote-connection.js')
          evaluate(window, desktoplessGlobal())
        } finally {
          registry.load = originalLoad
        }
        const registration = captured.find((r) => r && r.id === OFFICIAL_CLIENT_ID && typeof r.factory === 'function')
        if (!registration) throw new Error('did not capture the official client registration')
        const requireForOfficial = typeof modules.makeRequire === 'function'
          ? modules.makeRequire(OFFICIAL_CLIENT_ID, new Set(), () => {})
          : null
        if (requireForOfficial === null) throw new Error('module system has no makeRequire')
        officialExports = registration.factory(requireForOfficial)
        if (!officialExports || typeof officialExports.apply !== 'function') {
          throw new Error('re-evaluated official module has no apply export')
        }
      } catch (error) {
        return { ok: false, error: 'could not re-evaluate the official bundle: ' + describeError(error) }
      }

      // The original apply already mounted remote.remoteConnection. Calling
      // $mount again would report "already mounted", so make only that one
      // method a no-op for the duration of this second apply and restore it
      // right afterwards. (A context whose `remote` is shadowed is not used:
      // that breaks the inject lookup for `remote.remoteConnection` itself.)
      const originalSymbol = Symbol.for('cordis.original')
      let rawRemote
      let previousMount
      try {
        const remoteProxy = ctx.remote
        rawRemote = remoteProxy[originalSymbol] || remoteProxy
        previousMount = Object.getOwnPropertyDescriptor(rawRemote, '$mount')
        Object.defineProperty(rawRemote, '$mount', {
          value: () => Promise.resolve(async () => {}),
          configurable: true, enumerable: false, writable: true,
        })
      } catch (error) {
        return { ok: false, error: 'could not stub $mount: ' + describeError(error) }
      }
      try {
        await officialExports.apply(ctx)
        return { ok: true, mode: 'desktop-reeval' }
      } catch (error) {
        return { ok: false, error: describeError(error) }
      } finally {
        try {
          if (previousMount) Object.defineProperty(rawRemote, '$mount', previousMount)
          else delete rawRemote.$mount
        } catch { /* restore is best effort */ }
      }
    }

    const inject = ['slots', 'locale', 'remote', 'remoteAccess', 'resources', 'connection']

    function apply(ctx) {
      const official = { ok: false, mode: 'pending', error: null }

      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'easyremote',
        order: 26,
        label: () => 'EasyTier 远程访问',
      }, EasyRemoteSection)), 'easyremote: settings section')

      let cancelled = false
      ctx.effect(() => {
        const task = enableOfficialRemoteConnection(ctx).then((result) => {
          if (cancelled) return
          official.ok = result.ok
          official.mode = result.mode || null
          official.error = result.error || null
          setOfficialState({ status: result.ok ? 'ok' : 'error', mode: result.mode || null, error: result.error || null })
          if (!result.ok) console.warn('[dsh-easyremote] official remote connection UI not enabled:', result.error)
        }, (error) => {
          if (cancelled) return
          official.error = describeError(error)
          setOfficialState({ status: 'error', mode: null, error: official.error })
          console.warn('[dsh-easyremote] official remote connection UI failed:', error)
        })
        void task
        return () => { cancelled = true }
      }, 'easyremote: official remote connection UI')

      // The approval UI and device directory are reached through the official
      // Remote namespaces mounted by the remote-connection / device-hub plugins.
      ctx.inject(['remote.remoteConnection'], (scope) => {
        const service = scope.remote.remoteConnection
        clientServices.remoteConnection = service
        return () => { if (clientServices.remoteConnection === service) clientServices.remoteConnection = null }
      })
      ctx.inject(['remote.deviceHub'], (scope) => {
        const service = scope.remote.deviceHub
        clientServices.deviceHub = service
        return () => { if (clientServices.deviceHub === service) clientServices.deviceHub = null }
      })
    }

    const exports = { apply, inject }
    return exports
  },
})
