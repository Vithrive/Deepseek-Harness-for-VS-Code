'use strict';
/**
 * 外部 dsh（systemd）令牌发现的纯解析测试（不依赖 VS Code / 真实 systemd）。
 * 运行：node test/service-token-discovery.test.js
 * 覆盖：
 *  1) ss / lsof 监听 PID 解析
 *  2) /proc/<pid>/cgroup → systemd 服务单元与 user/system scope
 *  3) journalctl 输出 → 最后一条带令牌的 `dsh web: <url>`
 */
const path = require('path');
const Module = require('module');

const vscodeStub = {
  workspace: {
    getConfiguration: () => ({ get: (k, d) => d }),
    workspaceFolders: []
  },
  env: { remoteName: undefined },
  window: {},
  commands: { registerCommand: () => ({ dispose() {} }) },
  Uri: { parse: (u) => ({ toString: () => u }) }
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};

const ext = require(path.join(__dirname, '..', 'extension.js')).__internals;
const {
  parseSsListeningPid,
  parseLsofListeningPids,
  parseSystemdServiceFromCgroup,
  extractDshAuthUrlFromJournal
} = ext;

let passed = 0;
function ok(cond, name) {
  if (!cond) { console.error('  ✗ ' + name); throw new Error('断言失败: ' + name); }
  passed += 1;
  console.log('  ✓ ' + name);
}
function eq(actual, want, name) {
  const a = JSON.stringify(actual);
  const w = JSON.stringify(want);
  if (a !== w) { console.error('  ✗ ' + name + '（实际 ' + a + '，期望 ' + w + '）'); throw new Error('断言失败: ' + name); }
  ok(true, name);
}

console.log('[1] ss -ltnp → 监听 PID');
eq(parseSsListeningPid('LISTEN 0 511 127.0.0.1:3080 0.0.0.0:* users:(("MainThread",pid=1300570,fd=22))'), 1300570, '标准 ss 输出');
eq(parseSsListeningPid('LISTEN 0 511 127.0.0.1:3080 0.0.0.0:*'), null, '无 users 列 → null');
eq(parseSsListeningPid(''), null, '空输出 → null');

console.log('[2] lsof -t → PID 列表');
eq(parseLsofListeningPids('1300570\n'), [1300570], '单个 PID');
eq(parseLsofListeningPids('123\n456\n'), [123, 456], '多个 PID');
eq(parseLsofListeningPids(''), [], '空输出 → []');
eq(parseLsofListeningPids('not-a-pid'), [], '非数字 → []');

console.log('[3] /proc/<pid>/cgroup → systemd 单元');
eq(
  parseSystemdServiceFromCgroup('0::/user.slice/user-1000.slice/user@1000.service/app.slice/dsh-web.service'),
  { unit: 'dsh-web.service', user: true },
  '用户级 service（user@1000.service 之下）'
);
eq(
  parseSystemdServiceFromCgroup('0::/system.slice/dsh-web.service'),
  { unit: 'dsh-web.service', user: false },
  '系统级 service'
);
eq(
  parseSystemdServiceFromCgroup('9:name=systemd:/user.slice/user-1000.slice/user@1000.service/app.slice/dsh-web.service'),
  { unit: 'dsh-web.service', user: true },
  'cgroup v1 行格式'
);
eq(
  parseSystemdServiceFromCgroup('0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-gnome-terminal-123.scope'),
  null,
  '普通 scope（非 service）→ null'
);
eq(parseSystemdServiceFromCgroup(''), null, '空 cgroup → null');

console.log('[4] journalctl 输出 → 认证 URL');
const TOKEN_A = 'DfSW0YS9U5WoTy4kOfCZvtc6whL04tlE8OnojFeSFCY';
const TOKEN_B = 'F5mKIaWDn9BUhaTjc22xPBBowMcUyP1_2y3QSc6MUZA';
eq(
  extractDshAuthUrlFromJournal(`dsh web: http://127.0.0.1:3080/?token=${TOKEN_A}\n`),
  `http://127.0.0.1:3080/?token=${TOKEN_A}`,
  '单条启动行'
);
eq(
  extractDshAuthUrlFromJournal(
    `dsh web: http://127.0.0.1:3080/?token=${TOKEN_A}\n` +
    `[llm] model listing loaded\n` +
    `dsh web: http://127.0.0.1:3080/?token=${TOKEN_B}\n` +
    `[llm] model listing loaded\n`
  ),
  `http://127.0.0.1:3080/?token=${TOKEN_B}`,
  '多条时取最后一条（当前进程）'
);
eq(
  extractDshAuthUrlFromJournal(
    `dsh web: http://127.0.0.1:3080/\n` +
    `dsh web: http://127.0.0.1:3080/?token=${TOKEN_A}\n` +
    `dsh web: http://127.0.0.1:3080/\n`
  ),
  `http://127.0.0.1:3080/?token=${TOKEN_A}`,
  '忽略不带令牌的旧版启动行'
);
eq(
  extractDshAuthUrlFromJournal(
    `dsh web: http://127.0.0.1:3080/?token=${TOKEN_A}\n` +
    `[log] 用户引用过 dsh web: http://127.0.0.1:3080/?token=${TOKEN_B}\n`,
    false
  ),
  `http://127.0.0.1:3080/?token=${TOKEN_A}`,
  '按 PID 读取时取第一条（启动行），不被后续同形日志覆盖'
);
eq(
  extractDshAuthUrlFromJournal('12月 03 17:00:52 debian dsh[1300570]: dsh web: http://127.0.0.1:3080/?token=' + TOKEN_A + '\n'),
  `http://127.0.0.1:3080/?token=${TOKEN_A}`,
  '兼容带 journal 前缀的行'
);
eq(extractDshAuthUrlFromJournal('nothing here\n'), null, '无启动行 → null');
eq(extractDshAuthUrlFromJournal('dsh web: not-a-url\n'), null, '无 token 参数的启动行 → null');

console.log('\n全部通过：' + passed + ' 项断言 ✓');
process.exit(0);
