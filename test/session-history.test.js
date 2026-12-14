'use strict';
/**
 * 会话历史 RPC 兼容性回归测试（仅使用本地模拟服务）。
 * 运行：node --test test/session-history.test.js
 */
const assert = require('assert');
const http = require('http');
const Module = require('module');
const path = require('path');
const test = require('node:test');

const vscodeStub = {
  workspace: { getConfiguration: () => ({ get: (k, d) => d }), workspaceFolders: [] },
  env: {}, window: {}, commands: { registerCommand: () => ({ dispose() {} }) },
  Uri: { parse: (u) => ({ toString: () => u }) }
};
const origLoad = Module._load;
let fetchSessionHistory;
try {
  Module._load = function (request) {
    if (request === 'vscode') return vscodeStub;
    return origLoad.apply(this, arguments);
  };
  ({ fetchSessionHistory } = require(path.join(__dirname, '..', 'extension.js')).__internals);
} finally {
  Module._load = origLoad;
}

// 每个用例独立绑定随机 loopback 端口，记录真实 RPC 请求供断言。
async function withServer(handler, run) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const call = { path: req.url, method: req.method, body: JSON.parse(body) };
        calls.push(call);
        const response = handler(call);
        res.writeHead(response.status || 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(response.body));
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ result: { ok: false, error: { message: String(err) } } }));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    await run(`http://127.0.0.1:${server.address().port}`, calls);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
}

const success = (value) => ({ body: { result: { ok: true, value } } });
const failure = (message) => ({ body: { result: { ok: false, error: { message } } } });
const missing = () => ({ status: 404, body: { error: 'not found' } });
const sid = 'test-session';
const records = [
  { seq: 2, event: { type: 'user/message', data: { text: 'hello' } } },
  { type: 'assistant/message', seq: 7, data: { text: 'world' } }
];
const expectedEvents = [records[0].event, records[1]];

function assertPageCall(call, seq, maxMessages) {
  assert.strictEqual(call.method, 'POST');
  assert.strictEqual(call.path, '/api/session/page');
  assert.strictEqual(call.body.type, 'client-request');
  assert.strictEqual(call.body.method, 'session/page');
  assert.deepStrictEqual(call.body.payload, {
    args: { request: { address: { kind: 'session', sessionId: sid }, throughSeq: seq, maxMessages } }
  });
}

for (const format of ['past cursor', 'history cut']) {
  for (const cursor of [7, 0, -1]) {
    test(`${format}：游标 ${cursor}${cursor < 0 ? ' 为空会话' : ' 并转换 records'}`, async () => {
      await withServer((call) => {
        if (call.path !== '/api/session/page') return missing();
        const seq = call.body.payload.args.request.throughSeq;
        if (seq === Number.MAX_SAFE_INTEGER) {
          const message = format === 'past cursor'
            ? `requested sequence ${seq} is past cursor ${cursor}`
            : `session history cut ${seq} exceeds ${cursor}`;
          return failure(message);
        }
        if (seq === cursor && cursor >= 0) return success({ records });
        return failure(`unexpected sequence ${seq}`);
      }, async (base, calls) => {
        const history = await fetchSessionHistory(base, sid);
        assert.deepStrictEqual(history, { events: cursor < 0 ? [] : expectedEvents });
        assert.strictEqual(calls.length, cursor < 0 ? 1 : 2, '不应退回旧历史路由');
        assertPageCall(calls[0], Number.MAX_SAFE_INTEGER, 1);
        if (cursor >= 0) assertPageCall(calls[1], cursor, 4000);
      });
    });
  }
}

test('两个 page 路由缺失时回退旧版 session.history', async () => {
  const legacyHistory = { events: [{ type: 'legacy', seq: 3 }], extra: 'unchanged' };
  await withServer((call) => {
    if (call.path === '/api/session.history') return success(legacyHistory);
    return missing();
  }, async (base, calls) => {
    assert.deepStrictEqual(await fetchSessionHistory(base, sid), legacyHistory);
    assert.deepStrictEqual(calls.map((call) => call.path), [
      '/api/session/page', '/api/session.page', '/api/session.history'
    ]);
    assertPageCall(calls[0], Number.MAX_SAFE_INTEGER, 1);
    assert.strictEqual(calls[1].method, 'POST');
    assert.strictEqual(calls[1].body.type, 'client-request');
    assert.strictEqual(calls[1].body.method, 'session.page');
    assert.deepStrictEqual(calls[1].body.payload, {
      address: { kind: 'session', sessionId: sid },
      throughSeq: Number.MAX_SAFE_INTEGER,
      maxMessages: 1
    });
    assert.strictEqual(calls[2].method, 'POST');
    assert.strictEqual(calls[2].body.type, 'client-request');
    assert.strictEqual(calls[2].body.method, 'session.history');
    assert.deepStrictEqual(calls[2].body.payload, { sessionId: sid });
  });
});
