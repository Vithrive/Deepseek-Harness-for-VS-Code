'use strict';
/**
 * Remote-SSH / Dev Containers 下的受管认证代理端到端测试（Issue #24）。
 * 运行：node test/remote-auth-proxy.test.js
 *
 * 场景等价性：
 * - 扩展宿主与 dsh 同机（回环），vscode.env.remoteName='ssh-remote'；
 * - 客户端 webview 访问不到宿主回环 → 用 asExternalUri 把端口转发到「客户端」；
 *   这里用真实的 TCP 转发器模拟 VS Code 的端口转发（保留 Host 头），
 *   因此可以验证：Host 变为客户端转发 authority 后的 Cookie 换发、代理来源校验、
 *   以及扩展自身 /api 调用是否带密钥头。
 *
 * 覆盖：
 *  1) 远程判定与代理创建（remote 模式）
 *  2) resolvePanelTarget 返回「客户端可达」的代理地址，并登记 authority 白名单
 *  3) 经转发地址加载持能力的跨站 iframe → 200；无能力和普通跨站请求 → 403
 *  4) 安全：无密钥 + 非白名单 Host → 403；扩展自身带 x-dsh-proxy-key → 放行
 *  5) 面板同源 API/WS 与扩展侧带密钥的 apiBase + dshRpc 均可用
 *  6) resolveBrowserUrl 经转发直达 DSH，仍可独立换发并使用浏览器 Cookie
 *  7) remoteAuthProxy=false 时退回无代理（引导路径）
 */
const http = require('http');
const crypto = require('crypto');
const net = require('net');
const path = require('path');
const Module = require('module');

const FAKE_DSH_PORT = 31118;
const FAKE_DSH_URL = 'http://127.0.0.1:' + FAKE_DSH_PORT;

// ---------------- vscode stub ----------------
const state = { remoteName: 'ssh-remote', allowRemoteProxy: true, throwExternal: false };
const vscodeStub = {
  workspace: {
    getConfiguration: () => ({
      get: (k, d) => {
        if (k === 'dshPanel.url') return FAKE_DSH_URL;
        if (k === 'dshPanel.remoteAuthProxy') return state.allowRemoteProxy;
        return d;
      }
    }),
    workspaceFolders: []
  },
  env: {
    get remoteName() { return state.remoteName; },
    async asExternalUri(uri) {
      if (state.throwExternal) throw new Error('端口转发不可用');
      const input = uri.toString();
      const u = new URL(input);
      const clientPort = await ensureForwarder(Number(u.port) || 80);
      return { toString: () => 'http://127.0.0.1:' + clientPort + u.pathname + u.search };
    }
  },
  window: { showWarningMessage: async () => undefined, showInformationMessage: async () => undefined },
  commands: { registerCommand: () => ({ dispose() {} }) },
  Uri: { parse: (u) => ({ toString: () => u }) }
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};

// ---------------- 客户端端口转发模拟（VS Code asExternalUri 行为） ----------------
const forwarders = new Map(); // serverPort -> clientPort
const forwardServers = [];
function ensureForwarder(serverPort) {
  if (forwarders.has(serverPort)) return forwarders.get(serverPort);
  const p = new Promise((resolve) => {
    const proxy = net.createServer((sock) => {
      const up = net.connect(serverPort, '127.0.0.1');
      sock.pipe(up);
      up.pipe(sock);
      const destroy = () => { try { sock.destroy(); } catch { /* noop */ } try { up.destroy(); } catch { /* noop */ } };
      sock.on('error', destroy);
      up.on('error', destroy);
    });
    proxy.on('error', () => resolve(null));
    proxy.listen(0, '127.0.0.1', () => {
      forwardServers.push(proxy);
      const clientPort = proxy.address().port;
      forwarders.set(serverPort, clientPort);
      resolve(clientPort);
    });
  });
  forwarders.set(serverPort, p); // 占位，避免并发重复创建
  return p;
}

const ext = require(path.join(__dirname, '..', 'extension.js'));
const {
  ensureAuthProxy, learnDshToken, apiBase, dshRpc, resolvePanelTarget, resolveBrowserUrl,
  needsPortForwarding, buildIframeHtml
} = ext.__internals;

// ---------------- 模拟 dsh web 的回环围栏与认证 ----------------
function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }

// 先验证请求来源，再验证启动令牌或 Cookie；回环测试不启用任何额外受信域名。
function isTrustedRequest(req) {
  const { host, origin, 'sec-fetch-site': site } = req.headers;
  if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host || '') || site === 'cross-site') return false;
  if (origin === undefined) return true;
  try {
    const u = new URL(origin);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.host === new URL(`${u.protocol}//${host}`).host;
  } catch {
    return false;
  }
}

class FakeDsh {
  constructor() {
    this.token = b64url(crypto.randomBytes(32));
    this.minted = new Map(); // authority -> cookie value
    this.server = http.createServer((req, res) => this.onRequest(req, res));
    this.server.on('upgrade', (req, socket) => this.onUpgrade(req, socket));
  }
  listen(port) { return new Promise((done) => this.server.listen(port, '127.0.0.1', done)); }
  close() { return new Promise((done) => this.server.close(() => done())); }
  onRequest(req, res) {
    if (!isTrustedRequest(req)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('forbidden');
      return;
    }
    const authority = String(req.headers.host || '');
    const url = new URL(req.url, 'http://x');
    const given = url.searchParams.getAll('token');
    if (url.pathname === '/' && given.length > 0) {
      if (req.method === 'GET' && given.length === 1 && given[0] === this.token && authority) {
        const cookie = 'dsh-auth=v1.' + b64url(crypto.randomBytes(16));
        this.minted.set(authority, cookie);
        res.writeHead(303, {
          location: '/',
          'set-cookie': `${cookie}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict`
        });
        res.end();
        return;
      }
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end('auth required');
      return;
    }
    if (!this.isAuthed(req, authority)) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end('auth required');
      return;
    }
    if (url.pathname === '/' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!DOCTYPE html><html><body>REMOTE-FAKE-DSH</body></html>');
      return;
    }
    if (url.pathname === '/api/session/list' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ result: { ok: true, value: { items: [{ id: 's1', host: authority }] } } }));
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  }
  onUpgrade(req, socket) {
    if (!isTrustedRequest(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!this.isAuthed(req, req.headers.host)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    const accept = crypto.createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  }
  isAuthed(req, authority) {
    const raw = req.headers.cookie;
    if (!raw || !authority) return false;
    const expected = this.minted.get(authority);
    return !!expected && String(raw).split(/;\s*/).includes(expected);
  }
}

// ---------------- 小工具 ----------------
const testAgent = new http.Agent({ keepAlive: false, maxSockets: 8 });
function request(port, method, reqPath, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: reqPath, method, agent: testAgent,
      headers: body ? { ...headers, 'content-length': Buffer.byteLength(body) } : headers
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode, headers: res.headers, body: '' });
    });
    req.setTimeout(5000, () => req.destroy(new Error('mock DSH request timed out')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
let passed = 0;
function ok(cond, name) {
  if (!cond) { console.error('  ✗ ' + name); throw new Error('断言失败: ' + name); }
  passed += 1;
  console.log('  ✓ ' + name);
}

async function main() {
  const dsh = new FakeDsh();
  await dsh.listen(FAKE_DSH_PORT);

  console.log('[1] 远程判定 + 代理创建');
  ok(needsPortForwarding() === true, 'remoteName=ssh-remote → 需要端口转发');
  const proxy = await ensureAuthProxy();
  ok(!!proxy, '远程 + 回环目标 → 代理已创建');
  ok(proxy.remoteMode() === true, '代理为 remote 模式（启用来源校验）');
  const proxyPort = proxy.port();
  ok(proxy.baseUrl() === 'http://127.0.0.1:' + proxyPort, '代理地址仍是宿主回环');

  console.log('[2] resolvePanelTarget：返回客户端可达地址');
  ok(learnDshToken('dsh web: ' + FAKE_DSH_URL + '/?token=' + dsh.token), '学习启动令牌');
  await proxy.waitAuthed(4000);
  ok(proxy.hasCookieForBase(), '宿主来源 Cookie 已换发');
  const target = await resolvePanelTarget(false);
  ok(target && typeof target.displayUrl === 'string', '返回 displayUrl');
  ok(target.displayUrl.startsWith('http://127.0.0.1:') && target.displayUrl !== proxy.baseUrl(), 'displayUrl 是转发后的客户端地址（不等于宿主代理地址）');
  const clientPort = Number(new URL(target.displayUrl).port);
  ok(clientPort > 0 && clientPort !== proxyPort, '客户端端口与宿主代理端口不同（真实转发）');
  const authorities = proxy.status().clientAuthorities;
  ok(authorities.includes('127.0.0.1:' + clientPort), '已登记客户端 authority 白名单');

  console.log('[3] 经客户端转发地址加载面板（Host=客户端 authority）');
  const panelUrl = new URL(target.displayUrl);
  const panelPath = panelUrl.pathname + panelUrl.search;
  const iframeHeaders = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' };
  ok((await request(clientPort, 'GET', panelUrl.pathname, { headers: iframeHeaders })).status === 403,
    '转发地址的普通跨站 iframe 没有面板能力 → 403');
  const embedded = await request(clientPort, 'GET', panelPath, { headers: iframeHeaders });
  ok(embedded.status === 200 && /REMOTE-FAKE-DSH/.test(embedded.body), '真实转发链路中的持能力 iframe → 200');
  ok(embedded.headers['referrer-policy'] === 'no-referrer' && embedded.headers['cache-control'] === 'no-store',
    '面板响应禁止传播能力 URL 或缓存');
  ok((await request(clientPort, 'GET', panelPath, {
    headers: { ...iframeHeaders, origin: 'vscode-webview://test-panel' }
  })).status === 403, '即使持有面板能力，也不能放宽上游 Origin 检查');
  const page = await request(clientPort, 'GET', '/');
  ok(page.status === 200 && /REMOTE-FAKE-DSH/.test(page.body), '经转发地址访问首页 → 200（代理按客户端 authority 换发 Cookie）');
  // 面板 HTML：CSP frame-src 必须精确放行客户端转发地址的 origin，iframe src 就是该地址。
  const panelHtml = buildIframeHtml(target.displayUrl, 1, 'off');
  ok(panelHtml.includes('frame-src http://127.0.0.1:' + clientPort), '面板 CSP frame-src 指向客户端转发 origin');
  ok(panelHtml.includes('src="' + target.displayUrl + '"'), 'iframe src 使用转发后的地址');

  console.log('[4] 远程来源校验（安全加固）');
  const noKeyOwnHost = await request(proxyPort, 'GET', '/', { headers: { host: '127.0.0.1:' + proxyPort } });
  ok(noKeyOwnHost.status === 403, '无密钥直接打宿主代理端口 → 403');
  const foreignHost = await request(proxyPort, 'GET', '/', { headers: { host: 'evil.example' } });
  ok(foreignHost.status === 403, '伪造 Host → 403');
  const key = proxy.keyHeaders();
  const withKey = await request(proxyPort, 'GET', '/', { headers: { host: '127.0.0.1:' + proxyPort, ...key } });
  ok(withKey.status === 200, '扩展自身带 x-dsh-proxy-key → 200');

  console.log('[5] 面板同源 API/WS 与扩展侧 /api 在远程下可用');
  const sameOrigin = { origin: panelUrl.origin, 'sec-fetch-site': 'same-origin' };
  const panelPost = await request(clientPort, 'POST', '/api/session/list', {
    headers: { ...sameOrigin, 'content-type': 'application/json' }, body: '{}'
  });
  ok(panelPost.status === 200 && JSON.parse(panelPost.body).result.value.items[0].host === panelUrl.host,
    '转发后的同源面板 API → 200，上游 Host 仍为客户端 authority');
  ok((await request(clientPort, 'POST', '/api/session/list', {
    headers: { 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, body: '{}'
  })).status === 403, '已换发 Cookie 的转发端口仍拒绝普通跨站 API');
  const upgradeHeaders = {
    connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
    'sec-websocket-key': crypto.randomBytes(16).toString('base64')
  };
  const upgrade = await request(clientPort, 'GET', '/ws', { headers: { ...upgradeHeaders, ...sameOrigin } });
  ok(upgrade.status === 101 && upgrade.headers.upgrade === 'websocket', '转发后的同源 WebSocket 升级 → 101');
  ok((await request(clientPort, 'GET', '/ws', {
    headers: { ...upgradeHeaders, ...sameOrigin, 'sec-fetch-site': 'cross-site' }
  })).status === 403, '已换发 Cookie 的转发端口仍拒绝跨站 WebSocket');
  const base = await apiBase();
  ok(base === proxy.baseUrl(), 'apiBase → 代理基址（扩展宿主侧）');
  const rpc = await dshRpc(base, 'session/list', {});
  ok(rpc && Array.isArray(rpc.items) && rpc.items.length === 1, 'dshRpc 经代理成功（httpPostJson 自带密钥头）');
  const noKeyPost = await request(proxyPort, 'POST', '/api/session/list', {
    body: '{}', headers: { host: '127.0.0.1:' + proxyPort, 'content-type': 'application/json' }
  });
  ok(noKeyPost.status === 403, '无密钥 POST /api → 403（同机他人无法借代理调 API）');

  console.log('[6] resolveBrowserUrl：经转发打开（不再是客户端本机 3080）');
  const browser = new URL(await resolveBrowserUrl());
  ok(browser.hostname === '127.0.0.1' && browser.port !== panelUrl.port && Number(browser.port) !== FAKE_DSH_PORT,
    '浏览器地址直达经转发的上游 DSH，而不是面板代理或宿主裸地址');
  ok(browser.searchParams.has('token') && !browser.searchParams.has('__dsh_vscode_embed'), '只携带浏览器认证所需的启动令牌');
  const browserPort = Number(browser.port);
  ok((await request(browserPort, 'GET', '/')).status === 401, '系统浏览器访问上游前须独立认证');
  const signedIn = await request(browserPort, 'GET', browser.pathname + browser.search);
  ok(signedIn.status === 303 && signedIn.headers.location === '/' && Array.isArray(signedIn.headers['set-cookie']),
    '系统浏览器经正常令牌换发收到自己的 Cookie');
  const browserCookie = signedIn.headers['set-cookie'][0].split(';', 1)[0];
  ok((await request(browserPort, 'GET', signedIn.headers.location, { headers: { cookie: browserCookie } })).status === 200,
    '系统浏览器使用自己的 Cookie 访问首页 → 200');

  console.log('[7] remoteAuthProxy=false → 退回无代理引导');
  state.allowRemoteProxy = false;
  ok((await ensureAuthProxy()) === null, '关闭远程代理 → ensureAuthProxy 返回 null');
  state.allowRemoteProxy = true;

  const proxPorxy = await ensureAuthProxy();
  ok(!!proxPorxy, '重新开启 → 代理可再次创建');

  console.log('[8] asExternalUri 失败 → 明确报错（不返回白屏地址）');
  state.throwExternal = true;
  const failed = await resolvePanelTarget(false);
  ok(failed && failed.forwardFailed === true, '转发失败返回 forwardFailed');
  ok(/端口转发失败/.test(String(failed.reason || '')), 'reason 说明端口转发失败');
  state.throwExternal = false;
  const recovered = await resolvePanelTarget(false);
  ok(recovered && typeof recovered.displayUrl === 'string' && recovered.displayUrl.startsWith('http://127.0.0.1:'), '恢复后可正常解析');

  // 关闭：先释放代理与 dsh，再关转发器；超时兜底保证进程确定性退出。
  await Promise.race([
    Promise.all([proxPorxy && proxPorxy.close ? proxPorxy.close().catch(() => {}) : Promise.resolve(), dsh.close().catch(() => {})]),
    new Promise((r) => setTimeout(r, 1500))
  ]);
  for (const s of forwardServers) { try { s.close(); } catch { /* noop */ } }
  console.log('\n全部通过：' + passed + ' 项断言 ✓');
  process.exit(0);
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
