# dsh-easyremote

让手机 / 另一台设备通过 **EasyTier 虚拟网** 访问这台电脑上的 DSH Desktop Host —— 自带 HTTPS、固定端口、长期登录，并在桌面窗口里把官方「远程连接」设置页放出来。

- **只填一个地址就能用**：在「设置 → EasyTier 远程访问」里填本机在 EasyTier 中的 IPv4 地址并保存。插件只监听这个地址。没有保存地址时会自动探测名称以 `et_` 开头的网卡（`et_1 → 192.0.2.10` 这类）作为默认值；面板还会列出本机所有网卡 IPv4 供一键填入。
- **HTTP + HTTPS**：同一地址上同时监听 HTTP（默认 57380）和 HTTPS（默认 57382，自签证书，SAN 为所填 IP）。HTTPS 证书首次使用时由插件用 `node:crypto` 现场生成（RSA-2048、SAN=IP、约 800 天有效）并保存在本机，不依赖 OpenSSL，不需要联网。
- **端口自动分配并固化**：首次启动优先用 57380 / 57382；若已被占用则向系统要空闲端口。最终选定的端口写进 `$DSH_HOME/easyremote/state.json`，之后重启保持同一组端口（外部占用导致冲突时可在面板点「重新分配端口」）。
- **设备保存，重启不用再扫码**：登录一次后，Desktop Host 重启即使 web 端口从 62452 变成别的随机数，手机端的登录 Cookie 仍然有效（默认约 30 天）。实现见下文「登录为什么会持久」。
- **扫码直达**：面板给出用 HTTPS EasyTier 地址生成的“登录二维码 / 地址二维码”，以及可复制的登录链接；二维码在浏览器本地用内联的 qrcodegen 生成，不经过第三方服务。
- **官方「远程连接」页**：在 Desktop 窗口里临时绕过 `dshDesktop` 检查，用官方客户端代码原样挂载 DSH 自带的「设置 → 远程连接」页（登录链接、配对申请等），不改 `app.asar`。
- **断线自动重连**（0.2.1）：DSH 自带指数退避重试（500 ms → 10 s 封顶），但浏览器发出 `offline` 事件（手机切 Wi-Fi/蜂窝、锁屏挂起 WebView）后会**暂停重试等 `online`**；手机上这个恢复事件经常丢失，于是左下角停在「连接中断，点击立即重连」需要手动点。本插件的 bundle patch 把 `connection.recovery.followBrowserNetwork` 设为 `false`（同时保留原有 `trustedHosts: !!js ctx.webStartup.trustedHosts`），客户端就不再监听浏览器网络状态、不再因 offline 暂停，而是无限重试直到连上。刷新页面或重启后生效。
- **配对申请（远程请求设备匹配）**（0.3.0）：面板新增「配对申请」卡片，直接列出官方匿名配对接口收到的待审批申请（配对码、来源 IP）并「批准 / 拒绝」。另一台设备打开 `https://<地址>:<端口>/` 未登录页面 → 点「申请设备配对」→ 把显示的 8 位配对码与桌面面板核对 → 批准，对方自动登录并拿到长期 Cookie。批准走官方 `remote.remoteConnection.pairingRequests/decidePairing` RPC；官方「设置 → 远程连接」页也能审批同一批申请。已验证整条链路：匿名申请 → 桌面批准 → 申请方 `/pairing/status` 返回 completed + Set-Cookie → 带该 Cookie 访问首页 200。
- **设备管理 / 设备簿**（0.3.0）：面板列出 DSH 设备目录（`ctx.remote.deviceHub.list`，在线/离线/配对中/最近登录），可把设备「保存设备」写进插件自己的持久设备簿（`$DSH_HOME/easyremote/devices.json`）；同一 DSH 设备再次出现按 hub id 或同名合并更新、不产生重复。可手动添加/移除、重命名（API），并提供「合并重复设备」把同名或多条指向同一 DSH 设备的记录合并为一条（合并 hubIds、备注、元数据、最近登录时间）。
- **首屏瘦身：Office 预览按需加载 + Brotli**（0.4.0）：Desktop 的第三方插件 `@huanlin/dsh-plugin-better-sidebar-plugin-office` 单文件 22.4 MB（gzip 后 5.4 MB），却只在打开 docx/xlsx/pptx 时才需要。反代把它在首屏组合包里替换成一个轻量占位（保留三个查看器注册），真正实现改为按内容寻址的 `/__easyremote_assets/office-<hash>.js`，首次打开文档时才下载（Brotli 3.47 MiB / gzip 4.25 MiB）。同时对首屏 JS/CSS 按客户端协商做 Brotli Q6 / gzip Q6，带内容 ETag 与 304、64 MiB 内存缓存，并在 HTML 的插件地址追加 `_er=<rev>` 破旧缓存、转发时剥掉。实测经 EasyTier 反代：首屏组合包 **11.12 MiB → 3.99 MiB**，浏览器实际首屏加载 **15.4 MiB → 6.76 MiB（-56%）**。

适用 DSH：`0.3.0-rc.2`（`engines.dsh: >=0.3.0-rc.1 <0.4.0-0`）。目前只在 **Windows 11 + DSH Desktop 0.3.0-rc.2** 实机验证；macOS / Linux、`dsh web` profile 以及真实 iOS / Android 手机尚未实测，见文末「普适性与验证范围」。

## 安装（给别人用）

**先决条件**

- 电脑端 DSH Desktop `0.3.0-rc.2`（本插件依赖它内部的官方远程连接 / 设备目录接口；DSH 0.4+ 未验证）。
- 电脑和手机都已加入 **同一个 EasyTier 虚拟网络**（插件不带 EasyTier，也不负责启动它）。
- 插件**没有发布到 npm**（`package.json` 里 `private: true`），从 GitHub 安装：`github:Singingmen/dsh-easyremote`。

### DSH Desktop

1. 在桌面端打开 **设置 → 插件**（左侧「插件」入口也行）的安装框，填 `github:Singingmen/dsh-easyremote` 安装；或者在任意会话里让 agent 用 `plugin_manager` 的 `install_bundle`，目标 spec 同样填 `github:Singingmen/dsh-easyremote`。装好后确认插件列表里 `dsh-easyremote` 处于启用状态。
2. **完全退出并重启 DSH Desktop**。
3. 打开 **设置 → EasyTier 远程访问**，按下面「使用」填本机 EasyTier 地址并保存。

### 命令行 / `dsh web`

已在使用 `web` profile 的机器：

```bash
dsh plugin --profile web add github:Singingmen/dsh-easyremote
# 重启正在跑的 dsh web
```

（`dsh plugin` 会把参数转交 pnpm；已在临时 `DSH_HOME` 里实测 `github:Singingmen/dsh-easyremote` 安装成功。`dsh web` 下的设置页与反代按代码应能工作，但本版本未实机验证。）

### 本地开发 / 从源码

```bash
git clone https://github.com/Singingmen/dsh-easyremote.git
cd dsh-easyremote
# 给 dsh web：
dsh plugin --profile web add link:"$(pwd)"
# Desktop 用桌面端「插件」安装框或 plugin_manager install_bundle 填入 link:<这个目录的绝对路径>
```

装完都要**重启一次** DSH Desktop（或重启对应 profile）。Desktop 的 `desktop` profile 由 Electron 客户端独占，不能直接 `dsh plugin --profile desktop add`；请走桌面端插件入口或 `plugin_manager`。

> 从 0.2.0 之前的旧版升级过来：第一次打开手机页面需要重新扫码登录一次（Host authority 改成了稳定的 `127.0.0.1`，旧 Cookie 的 audience 不同）；全新安装无此问题，之后正常重启不用再扫。

## EasyTier 准备（图形界面 GUI）

本插件不安装 EasyTier，也不启动它。请先按官方 **GUI** 教程把电脑和手机接入同一个 EasyTier 虚拟网络；命令行组网、自建共享节点等其他玩法这里不展开，按官网自行探索。

- EasyTier 官网：<https://www.easytier.cn/index.html>
- 官方 GUI 安装/下载教程：<https://www.easytier.cn/guide/installation_gui.html>（下载页：<https://www.easytier.cn/guide/download.html>）
- 官方 GUI「快速组网」：<https://www.easytier.cn/guide/gui/basic.html>

1. **官网下载安装 GUI**：打开官网 → 下载页（或上面的 GUI 安装教程）→ 选对应操作系统和硬件架构的 **图形界面程序** 安装；手机端安装对应的 Android App（iOS 见官网 GUI 安装页的 App Store 链接）。Windows 低版本若缺 WebView2，按官网教程安装 WebView2 或 Edge；Android 界面异常先更新 WebView。
2. **创建网络（第一台设备，通常是电脑）**：打开 EasyTier GUI → 点右上角「＋」新建网络 → 按官方「快速组网」截图填写：
   - **网络名称**（建议用足够复杂、不易冲突的名字）
   - **网络密码**
   - **初始节点**（填你能连上的节点；可自建或使用共享节点，见官方文档。电脑和手机必须填同一个）
   然后点「运行网络」。成功后界面会显示本机在该网络里的虚拟 IPv4（例如 `10.x.x.x`）；在「节点」里能看到对端。
3. **加入网络（其他设备，比如手机）**：在手机上安装 EasyTier App → 同样点「＋」→ **填与第一台完全相同的网络名称、网络密码和同一个初始节点** → 点「运行网络」。
   - EasyTier 节点**不区分服务端/客户端**，只要网络名称、网络密码、初始节点一致，就能互相发现并组网。
   - 虚拟 IPv4 由 EasyTier 分配（默认开 DHCP）。电脑和手机的这些虚拟 IPv4 就是下面「使用」里要填/要访问的地址，**不是**它们平时连 Wi-Fi 的局域网 IP。
4. 电脑和手机都显示运行成功后，再回到下面「使用」：把**电脑的虚拟 IPv4** 填进本插件的「EasyTier 远程访问」地址栏并保存，手机打开面板显示的 `https://<电脑虚拟IP>:<HTTPS端口>/`。

## 使用

1. 确认 EasyTier 已启动、手机和电脑在同一虚拟网络（还没装/没组网先看上一节）。在电脑的 EasyTier GUI 里找到分配给本机的虚拟 IPv4 地址。
2. 桌面端 **设置 → EasyTier 远程访问**：地址栏填这个 IP → **保存地址**。状态变为「运行中」后，卡片上会显示：
   - 主访问地址 `https://<你的地址>:<HTTPS端口>/`（备用 HTTP 也会显示）；
   - 登录二维码（HTTPS 登录链接，扫码直接完成登录）；
   - 地址二维码、登录链接复制按钮。
3. 手机浏览器首次打开 HTTPS 地址会提示“证书不受信任/连接不是私密连接”（自签证书的正常提示），选择「高级 → 继续前往」接受即可。
4. 下次桌面端重启后：手机直接打开同一个 HTTPS 地址（或书签）即可，无需重新扫码。桌面端 web 端口变化不影响；本插件端口已固化。
5. 桌面端设置里还会多出官方 **远程连接** 页。注意它的访问地址/登录链接是 DSH 自己公布的 `127.0.0.1:<随机端口>`，在桌面里会提示「当前地址无法用于跨设备登录」；跨设备请用本插件面板的二维码与链接。
6. （可选）**设备管理**：面板列出 DSH 设备目录，点「保存设备」写进插件设备簿；可手动添加 / 移除，并可「合并重复设备」。
7. （可选）**配对申请**：手机登录页点「申请设备配对」→ 电脑面板核对 8 位配对码后点「批准」，手机自动登录（见下）。

如果忘了地址/端口：面板上一直写着当前地址和 HTTP/HTTPS 端口；`state.json` 里也有。地址保存错导致“不在本机网卡上”时，改回正确 IP 或点「恢复自动探测」再保存。

### 远程申请设备配对（不用扫码 / 不用 token）

1. 另一台设备（手机）连上同一 EasyTier 网络，浏览器打开 `https://<地址>:<HTTPS端口>/`，首次接受自签证书后在登录页点「申请设备配对」。
2. 手机页面显示 8 位配对码；桌面端 **设置 → EasyTier 远程访问 → 配对申请** 或官方 **设置 → 远程连接** 会列出同一个配对码（来源 IP）。
3. 核对一致后点「批准」，手机页面自动完成登录并拿到长期 Cookie（与扫码/token 登录同一个 cookie 体系）。拒绝则点「拒绝」；配对码约 5 分钟过期，过期重新申请即可。
4. 审批通过后，新设备会出现在「设备管理 → DSH 设备目录」里，可点「保存设备」写进插件设备簿。

## 配置

Bundle 的 `cordis.patch.yml` 插入 `dsh-easyremote` 一行，可选 `config`（优先级低于面板里保存的地址与端口）：

```yaml
- id: dsh-easyremote
  config:
    address: 192.0.2.10   # 初始地址（面板保存后以 state.json 为准）
    httpPort: 57380         # 首次分配时优先尝试；0 表示让系统选
    httpsPort: 57382
    interfacePrefix: et_    # 自动探测的网卡名前缀
    tls: true               # false 则只开 HTTP
    optimize: true          # 首屏 Office 按需加载 + Brotli；false 则完全透传
    enabled: true
```

同一份 `cordis.patch.yml` 还给 DSH 自带的 `authentication-token` 与 `remote-connection` 两行设置了 `logoutRealm: dsh-easyremote`（见下），并给 `connection` 行设置了 `recovery.followBrowserNetwork: false`（断线自动重连，见上；`trustedHosts` 原样保留）。这三处都只在加载本 bundle 时生效，停用插件即恢复 DSH 默认。

## 持久状态放在哪

- `$DSH_HOME/easyremote/state.json` — `{ version, address, httpPort, httpsPort }`。`DSH_HOME` 默认是 `~/.dsh`。删除该文件即可让插件重新自动分配端口/自动探测地址。
- `$DSH_HOME/easyremote/devices.json` — 插件自己的设备簿 `{ version: 1, devices: [...] }`，每条含 `id/name/note/hubIds/kind/model/platform/browser/lastLoginAt/createdAt/updatedAt`。与 DSH 的实时设备目录分开保存；删除该文件即清空设备簿。
- `$DSH_HOME/easyremote/tls/<address>/{cert.pem,key.pem}` — 该地址的自签证书与私钥（首次使用或快过期时生成；地址变了自动为新 IP 生成新证书）。
- `$DSH_HOME/easyremote` 下没有首屏缓存文件：优化后的响应只放在进程内存里（上限 64 MiB），重启即失效。
- 登录 token 链接**不会**写盘或打日志：每次请求状态时通过官方 `webserver/entry-url` 事件现取。

## 登录为什么会持久（实现要点）

DSH 的 token 登录有三处跟“端口”绑在一起：

1. **Cookie 名与签名 audience** 来自请求的 `Host`。Desktop 的 web 端口每次启动随机，所以原先反代把 Host 改写成 `127.0.0.1:<随机端口>` 会让旧 Cookie 对不上。
2. **token 登录台账**（哪些设备登录过、是否被登出）按 `logoutRealm` 分目录；未配置时默认是 `web.protocol + web.port`，端口一变旧登录就被过滤掉。本插件在 bundle patch 里给 `authentication-token`（以及 `remote-connection`）设了固定 `logoutRealm: dsh-easyremote`。
3. 签名密钥保存在 DSH credentials 存储里（本来就是持久的）。

因此本插件把**发往上游的 Host 固定为 `127.0.0.1`、Origin 固定为 `http://127.0.0.1`**（DSH 的 loopback 信任规则允许任意 loopback authority；该地址与真实上游端口无关）。浏览器看到的仍是 `https://<EasyTier IP>:<端口>`，所以 Cookie 落在手机浏览器对应站点下；而 DSH 看到的 Host 永远一致、台账目录也一致 —— 重启后同一份 Cookie 仍能验签、命中台账。反代的 `Location` 会把上游绝对地址改写回公开的 HTTPS 源。

登录链接里的启动 token 仍只在本次 Host 进程内有效，但扫一次码换来的 Cookie 可持续约 30 天（`cookieMaxAgeDays` 默认 30；可在 profile 里覆盖 `authentication-token` 的配置来调整）。

## 安全边界

- 只绑定你填的那个 EasyTier IP（不是 `0.0.0.0`，不碰公网）；默认端口 57380/57382。
- 入站请求的 `Host` 必须等于本监听器的公开 authority（`<IP>:<端口>`），带 `Origin` 时必须是同一个源，否则 403 / 直接断开；`sec-fetch-site: cross-site` 原样透传由 DSH 的 fence 拒绝。这样不会把 DNS rebinding 或跨站请求洗成 loopback。
- 转发前只把 Host/Origin/Referer 改成稳定 loopback authority；响应方向把上游绝对 `Location` 改写回公开源并去掉 `Set-Cookie` 的 `Domain=`。
- HTTPS 为自签证书：首次连接手机浏览器会警告，接受后加密传输 token 与 Cookie。请只在自己信任的网络里使用；登录链接等同于 owner 凭据，勿外发。
- 停用插件即关闭两个监听、移除路由和设置页；`logoutRealm` 覆盖只在加载本 bundle 时生效。

## 普适性与验证范围

- **已验证**：Windows 11 + DSH Desktop 0.3.0-rc.2，电脑端设置 / HTTPS 反代 / 手机方向（Node HTTPS 客户端模拟）登录、扫码 token 换 Cookie、配对申请全链路；设备管理在普通浏览器（经代理登录的 Chromium）验证了渲染与保存，桌面窗口的设置页正常渲染（新卡片在下方滚动区，未逐一在桌面窗口里点击）。
- **没有实机验证**：macOS / Linux 桌面、`dsh web` 的浏览器页面、真实 iOS / Android 手机浏览器。按实现它们应能工作：反代、TLS、设备簿是纯 Node；`dsh web` 下不会走 Desktop 的官方页重挂逻辑（官方「远程连接」页本来就在）。
- **EasyTier 网卡名**：自动探测只认名称以 `et_` 开头的网卡（`interfacePrefix` 可配置）；Linux / macOS 上 EasyTier 网卡名可能不同，此时在面板手动填本机 EasyTier IPv4（候选列表会列出本机所有网卡 IPv4），或把 `interfacePrefix` 改成对应前缀。多网卡 / 多 VPN 并存时自动挑第一个 `et_*` IPv4，保存前核对一下面板列出的地址。
- **DSH 版本耦合**：`connection` 的 config 覆写依赖官方 web-app 行与 `ctx.webStartup.trustedHosts`；Desktop 的官方页重挂依赖 `dshDesktop` 全局、`window.__ModuleLoader__`、`remote.$mount` 等内部细节。升级到 0.4 前先读 changelog / 等适配；异常时插件自己的面板/反代通常仍可用，只有官方页重挂或 `connection` 补丁可能失效。
- **界面语言**：目前面板文案以中文为主（locale 里有英文字符串，但面板还有中文硬编码）；非中文用户能用但界面不完整英文化。
- **不绑定机器**：仓库里没有写死 IP / 机器名 / 路径；地址、端口、证书、设备簿都在各自用户的 `$DSH_HOME/easyremote/` 下生成。默认端口 57380/57382 被占用时首次会自动改用系统空闲端口并固化。

## 已知限制与维护点

- Office 延迟加载依赖三件事同时成立：官方 web-server 把插件模块打成 `plugins/??…` 组合包、Office 模块源码以 `window.__ModuleLoader__.load({ id: '@huanlin/dsh-plugin-better-sidebar-plugin-office' … })` 开头、且该段在组合包里逐字节只出现一次。任一条件不满足（插件升级改了形状、DSH 改了打包方式）就自动退回原样透传，页面照常可用，只是不再省那 5.4 MiB；这属于「静默降级」而非报错，排查时看响应头 `x-easyremote-assets` 是否为 `office-deferred`。
- 首屏优化只在手机/远程入口生效的路径上做转换（HTML、`plugins/??`、`/assets/*`、`/__easyremote_assets/*`）；`/api`、WebSocket、配对页与非 200 响应一律原样透传。
- 依赖 0.3.0-rc.2 的内部细节：`dshDesktop` 不可配置；官方 remote-connection client bundle 的源码可 `fetch`；`window.__ModuleLoader__.load` 可临时替换；`modules.makeRequire(owner, edges, cb)`；`ctx.remote[Symbol.for('cordis.original')]` 拿到 raw 服务后可以临时给它定义 own `$mount` no-op。官方升级后若这些变了，官方「远程连接」页会启用失败（面板显示「官方页启用失败：…」），本插件自己的面板/反代/HTTPS 不受影响。
- 自签 HTTPS 的浏览器警告无法避免（没有公共 CA 能给私有 EasyTier IP 签发）。如果需要完全无警告，可以把生成的 `cert.pem` 装进手机系统信任列表（Android：设置 → 安全 → 加密与凭据 → 安装证书；iOS：设置 → 通用 → 关于本机 → 证书信任设置）。这是可选操作。
- 同一个监听端口只服务这一个 DSH Host；地址可随时在面板修改。
- 官方「远程连接」页的地址/邀请基于 `webApp.getAdvertisedUrl()`（回环），所以其二维码邀请仍无法用于跨设备；跨设备登录二维码用本插件面板提供的。
- 依赖 `node:crypto` 的 RSA 密钥生成（首次 HTTPS 启动约几十毫秒到数百毫秒）；无外部 npm 依赖（除从 DSH 运行时取得的 React 与官方 `qrcode.react` 内联的 qrcodegen）。
- 断线自动重连是 DSH `client-connection` 的既有恢复循环 + 本插件改的一个 `followBrowserNetwork` 开关，只改变「offline 后是否暂停重试」，不会改变退避时长，也不解决网络本身长期断开；完全离线时客户端会一直按退避重试（最多每 10 秒一次）直到恢复。修改后需刷新页面或重启客户端才会读到新配置。

## 目录与开发

- `lib/index.js` — Host 半区（状态 API + HTTP/HTTPS/WS 反代 + 端口/地址持久化 + 设备簿 API `/easyremote/api/devices`：`GET` 列表，`POST` 的 `action` 为 `add | save-hub | merge | remove | rename`）
- `lib/assets.js` — 首屏优化（Office 模块延迟加载 + Brotli/gzip 协商 + ETag/304 + 内容寻址的按需资源路由）
- `lib/tls.js` — 纯 Node 的自签 X.509 证书生成（DER 组装 + RSA-SHA256）
- `src/client.js` — Client 半区源码；`src/qrcodegen.js` — 从 Profile 的 `qrcode.react@4.2.0` ESM 中摘出的 Project Nayuki `qrcodegen`（MIT）
- `scripts/build-client.mjs` — 把上面两者合成 `lib/client.js`
- `_selftest.mjs` — Host 半区离线自测（临时数据目录；模拟 DSH fence；HTTP+HTTPS+WSS；端口固化复验）
- `cordis.patch.yml`、`package.json`、`locale/*.json`、`icon.svg`

```bash
node scripts/build-client.mjs      # 改 src/client.js 后重建 lib/client.js
node _selftest.mjs                 # 19 checks passed
```

## License

MIT（见 `LICENSE`）。内联的 qrcodegen 版权归 Project Nayuki（MIT）。
