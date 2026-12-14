'use strict';

// Issue #40：使用真实认证代理与隔离的本地 DSH 围栏模拟器，不访问网络服务。
// 运行：node --test test/auth-proxy-issue40.test.js
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const Module = require('node:module');
const { test } = require('node:test');

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return {
    workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }), workspaceFolders: [] },
    env: {}, window: {}, commands: {}, Uri: {}
  };
  return originalLoad.apply(this, arguments);
};
let createAuthProxy;
try {
  ({ createAuthProxy } = require(path.join(__dirname, '..', 'extension.js')).__internals);
} finally {
  Module._load = originalLoad;
}

const PARAM = '__dsh_vscode_embed';
const TOKEN = 'test-only-dsh-token';
const iframeHeaders = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' };

// 模拟 DSH 的 Host / Origin / Fetch Metadata 围栏，再检查代理所注入的认证 Cookie。
// 对 token 换发也执行相同围栏，避免测试桩意外放宽安全条件。
function createFakeDsh() {
  const seen = [];
  const cookies = new Map();
  const sockets = new Set();
  let proxyAuthority = '';
  function handle(req, res, upgradedSocket) {
    const record = { method: req.method, url: req.url, headers: { ...req.headers }, upgrade: !!upgradedSocket };
    seen.push(record);
    const host = req.headers.host;
    const origin = req.headers.origin;
    const trusted = host === proxyAuthority && (!origin || origin === `http://${host}`)
      && req.headers['sec-fetch-site'] !== 'cross-site';
    const url = new URL(req.url, 'http://fake.invalid');
    let status = 200;
    if (!trusted) status = 403;
    else if (url.pathname === '/' && url.searchParams.has('token')) {
      if (req.method === 'GET' && url.searchParams.getAll('token').length === 1 && url.searchParams.get('token') === TOKEN) {
        const cookie = `dsh-test=${host}`;
        cookies.set(host, cookie);
        res.writeHead(303, { location: '/', 'set-cookie': `${cookie}; Path=/; HttpOnly; SameSite=Strict` });
        res.end();
        return;
      }
      status = 401;
    } else if (req.headers.cookie !== cookies.get(host) || !cookies.has(host)) status = 401;
    if (upgradedSocket) {
      if (status !== 200) {
        upgradedSocket.end(`HTTP/1.1 ${status} Rejected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      } else {
        upgradedSocket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
        upgradedSocket.on('data', data => upgradedSocket.write(data));
      }
      return;
    }
    res.writeHead(status, { 'content-type': 'text/plain' });
    res.end(status === 200 ? 'FAKE-DSH-OK' : `rejected ${status}`);
  }
  const server = http.createServer((req, res) => handle(req, res, null));
  server.on('upgrade', (req, socket) => handle(req, null, socket));
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return {
    seen,
    setProxyAuthority: authority => { proxyAuthority = authority; },
    listen: () => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    close: () => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(resolve); })
  };
}

function request(port, reqPath, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, agent: false, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      res.on('error', reject);
    });
    req.setTimeout(3000, () => req.destroy(new Error('HTTP timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

function websocket(port, reqPath, headers) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let received = '';
    let done = false;
    function finish(err, result) {
      if (done) return;
      done = true;
      socket.destroy();
      if (err) reject(err); else resolve(result);
    }
    socket.setTimeout(3000, () => finish(new Error('WS timeout')));
    socket.on('error', err => finish(err));
    socket.on('end', () => { if (!done) finish(new Error('WS closed before response')); });
    socket.on('connect', () => {
      const lines = [`GET ${reqPath} HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Connection: Upgrade', 'Upgrade: websocket',
        'Sec-WebSocket-Key: x3JJHMbDL1EzLkh9GBhXDw==', 'Sec-WebSocket-Version: 13'];
      for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
      socket.write(lines.join('\r\n') + '\r\n\r\n');
    });
    socket.on('data', data => {
      received += data.toString();
      if (received.includes('\r\n\r\n')) {
        const match = /^HTTP\/1\.1 (\d{3})/.exec(received);
        if (!match) return finish(new Error('Invalid WS response'));
        finish(null, Number(match[1]));
      }
    });
  });
}

function targetPath(url) {
  const parsed = new URL(url);
  return parsed.pathname + parsed.search;
}

test('issue #40: 只豁免持有能力密钥的 iframe 跨站导航', async t => {
  assert.equal(typeof createAuthProxy, 'function', '__internals.createAuthProxy 必须可用');
  const dsh = createFakeDsh();
  const dshPort = await dsh.listen();
  let proxy;
  try {
    proxy = await createAuthProxy(`http://127.0.0.1:${dshPort}`, { remote: false });
    const port = proxy.port();
    const authority = `127.0.0.1:${port}`;
    const origin = `http://${authority}`;
    dsh.setProxyAuthority(authority);
    proxy.onToken(TOKEN);
    await proxy.waitAuthed(3000);
    assert.equal(proxy.hasCookieForBase(), true, '代理应先成功换取上游认证 Cookie');
    assert.equal(typeof proxy.embedUrl, 'function');
    const embedded = new URL(proxy.embedUrl(`${origin}/?keep=one%20two&keep=three#section`));
    const secret = embedded.searchParams.get(PARAM);
    assert.ok(secret && secret.length >= 24, '嵌入能力必须包含足够长的随机密钥');
    assert.deepEqual(embedded.searchParams.getAll('keep'), ['one two', 'three']);
    assert.equal(embedded.hash, '#section');
    const markedPath = targetPath(embedded);
    const latest = () => dsh.seen[dsh.seen.length - 1];
    const assertNoSecret = record => {
      assert.equal(new URL(record.url, origin).searchParams.has(PARAM), false, '能力参数不得转发上游');
      assert.equal(record.url.includes(secret), false, '能力密钥不得出现在上游 URL');
    };

    await t.test('合法跨站 iframe 返回 200，只移除 sec-fetch-site 且隐藏能力', async () => {
      const result = await request(port, markedPath, { headers: iframeHeaders });
      assert.equal(result.status, 200);
      assert.equal(result.body, 'FAKE-DSH-OK');
      assert.equal(result.headers['referrer-policy'], 'no-referrer');
      assert.equal(result.headers['cache-control'], 'no-store');
      const record = latest();
      assertNoSecret(record);
      assert.deepEqual(new URL(record.url, origin).searchParams.getAll('keep'), ['one two', 'three']);
      assert.equal(record.headers.host, authority);
      assert.equal(record.headers['sec-fetch-site'], undefined);
      assert.equal(record.headers['sec-fetch-mode'], 'navigate');
      assert.equal(record.headers['sec-fetch-dest'], 'iframe');
      assert.ok(record.headers.cookie, '测试必须走认证 Cookie 注入');
    });

    await t.test('无密钥、错误密钥或重复密钥的跨站文档拒绝', async () => {
      for (const reqPath of ['/', `/?${PARAM}=`, `/?${PARAM}=wrong`, `${markedPath}&${PARAM}=${encodeURIComponent(secret)}`]) {
        const response = await request(port, reqPath, { headers: iframeHeaders });
        assert.equal(response.status, 403, reqPath === '/' ? '无密钥' : '错误或重复密钥');
        assert.equal(latest().headers['sec-fetch-site'], 'cross-site');
        assertNoSecret(latest());
      }
    });

    await t.test('携能力的非跨站导航也禁用 Referer 和缓存', async () => {
      for (const site of [undefined, 'same-origin', 'same-site', 'none']) {
        const headers = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' };
        if (site) headers['sec-fetch-site'] = site;
        const response = await request(port, markedPath, { headers });
        assert.equal(response.status, 200);
        assert.equal(response.headers['referrer-policy'], 'no-referrer');
        assert.equal(response.headers['cache-control'], 'no-store');
        assert.equal(latest().headers['sec-fetch-site'], site);
        assertNoSecret(latest());
      }
    });

    await t.test('密钥不能绕过 POST、资源、顶级导航或不完整的 Fetch Metadata', async () => {
      const cases = [
        { method: 'POST', headers: iframeHeaders, body: 'write' },
        { headers: { ...iframeHeaders, 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' } },
        { headers: { ...iframeHeaders, 'sec-fetch-dest': 'document' } },
        { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe' } },
        { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' } }
      ];
      for (const options of cases) {
        const response = await request(port, markedPath, options);
        assert.equal(response.status, 403, JSON.stringify(options));
        assert.equal(latest().headers['sec-fetch-site'], 'cross-site');
        assertNoSecret(latest());
      }
      const nonRoot = `/api/echo?${PARAM}=${encodeURIComponent(secret)}`;
      assert.equal((await request(port, nonRoot, { headers: iframeHeaders })).status, 403, '非根路径不能豁免');
      assert.equal(latest().headers['sec-fetch-site'], 'cross-site');
      assertNoSecret(latest());
    });

    await t.test('密钥不豁免 Host 或 Origin 围栏', async () => {
      for (const headers of [
        { ...iframeHeaders, host: `evil.example:${port}` },
        { ...iframeHeaders, origin: 'https://evil.example' }
      ]) {
        assert.equal((await request(port, markedPath, { headers })).status, 403);
        if (headers.host) assert.equal(latest().headers['sec-fetch-site'], 'cross-site', '不受信 Host 不能触发头清理');
        if (headers.origin) assert.equal(latest().headers.origin, headers.origin, '不能移除不受信 Origin');
        assertNoSecret(latest());
      }
    });

    await t.test('跨站 WS 不绕过且能力不泄漏；同源 WS 正常', async () => {
      assert.equal(await websocket(port, markedPath, { ...iframeHeaders, origin: 'https://evil.example' }), 403);
      assert.equal(latest().upgrade, true);
      assert.equal(latest().headers['sec-fetch-site'], 'cross-site');
      assertNoSecret(latest());
      assert.equal(await websocket(port, '/ws', { origin, 'sec-fetch-site': 'same-origin' }), 101);
      assert.equal(latest().headers.host, authority);
      assert.equal(latest().headers.origin, origin);
      assert.ok(latest().headers.cookie);
    });

    await t.test('同源 API、正常无标记访问保持原样', async () => {
      assert.equal((await request(port, '/api/echo?keep=1', {
        method: 'POST', body: 'data', headers: { origin, 'sec-fetch-site': 'same-origin' }
      })).status, 200);
      assert.equal(latest().url, '/api/echo?keep=1');
      assert.equal(latest().headers.origin, origin);
      assert.equal(latest().headers['sec-fetch-site'], 'same-origin');
      assert.equal((await request(port, '/?plain=1')).status, 200);
      assert.equal(latest().url, '/?plain=1');
      assert.equal(latest().headers['sec-fetch-site'], undefined);
    });
  } finally {
    if (proxy) await proxy.close();
    await dsh.close();
  }
});
