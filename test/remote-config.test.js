'use strict';

const assert = require('assert');
const Module = require('module');
const manifest = require('../package.json');

const localUrl = 'http://127.0.0.1:3080';
const remoteUrl = 'http://127.0.0.1:3998';
const workspaceUrl = 'http://127.0.0.1:4998';
const forwardedUrl = 'http://127.0.0.1:41000/';
const state = {};
const inspectedKeys = [];
const externalCalls = [];
const vscode = {
  workspace: {
    getConfiguration: () => ({
      get(key, fallback) {
        if (key === 'dshPanel.url') return state.merged ?? fallback;
        if (key === 'dshPanel.host') return '::1';
        if (key === 'dshPanel.port') return 6789;
        if (key === 'dshPanel.remoteAuthProxy') return false;
        return fallback;
      },
      inspect: state.hasInspect ? (key) => {
        inspectedKeys.push(key);
        return state.inspected;
      } : undefined
    })
  },
  env: {
    get remoteName() { return state.remoteName; },
    async asExternalUri(uri) {
      externalCalls.push(uri.toString());
      return { toString: () => forwardedUrl };
    }
  },
  Uri: { parse: (value) => ({ toString: () => value }) }
};

const originalLoad = Module._load;
let extension;
Module._load = function (request) {
  if (request === 'vscode') return vscode;
  return originalLoad.apply(this, arguments);
};
try {
  extension = require('../extension.js');
} finally {
  Module._load = originalLoad;
}
const { getUrl, getHost, getPort, resolveBrowserUrl } = extension.__internals;

function configure(overrides = {}) {
  inspectedKeys.length = 0;
  externalCalls.length = 0;
  Object.assign(state, {
    remoteName: 'ssh-remote',
    merged: localUrl,
    hasInspect: true,
    inspected: { globalLocalValue: localUrl, globalRemoteValue: remoteUrl, globalValue: remoteUrl },
    ...overrides
  });
}

async function main() {
  const settings = manifest.contributes.configuration.properties;
  assert.strictEqual(settings['dshPanel.url'].scope, 'machine-overridable');
  assert.strictEqual(settings['dshPanel.url'].default, localUrl);

  configure();
  assert.strictEqual(getUrl(), remoteUrl, 'Remote-SSH 同一个 URL 键的显式远程值胜过错误的本机合并值');
  assert.strictEqual(getHost(), '::1', '连接 URL 不改变启动主机');
  assert.strictEqual(getPort(), 6789, '连接 URL 不改变启动端口');
  assert.deepStrictEqual(inspectedKeys, ['dshPanel.url']);
  assert.strictEqual(await resolveBrowserUrl(), forwardedUrl);
  assert.deepStrictEqual(externalCalls, [remoteUrl], '端口转发收到的是选中的服务器地址，不是本机设置');

  configure({ merged: remoteUrl });
  assert.strictEqual(getUrl(), remoteUrl, '正常的 VS Code 合并值保持不变');
  configure({ merged: undefined, inspected: { globalRemoteValue: remoteUrl } });
  assert.strictEqual(getUrl(), remoteUrl, '没有显式本机值时，兼容 get 仅返回清单默认值的宿主');

  configure({ merged: workspaceUrl, inspected: { globalRemoteValue: remoteUrl, workspaceValue: workspaceUrl } });
  assert.strictEqual(getUrl(), workspaceUrl, '工作区可覆盖远程用户设置');
  for (const scope of ['workspaceValue', 'workspaceFolderValue']) {
    configure({ inspected: { globalLocalValue: localUrl, globalRemoteValue: remoteUrl, [scope]: localUrl } });
    assert.strictEqual(getUrl(), localUrl, `${scope} 即使同本机值也不被误覆盖`);
  }
  configure({ inspected: { globalLocalValue: localUrl, globalRemoteValue: remoteUrl, policyValue: localUrl } });
  assert.strictEqual(getUrl(), localUrl, '不覆盖策略限定的 URL');
  configure({ inspected: { globalLocalValue: localUrl, globalRemoteValue: remoteUrl, globalValue: localUrl } });
  assert.strictEqual(getUrl(), localUrl, 'VS Code 的合并全局值不支持远程候选时不改写');
  configure({ merged: workspaceUrl });
  assert.strictEqual(getUrl(), workspaceUrl, '未确认来自本机或默认值的合并结果不改写');

  configure({ inspected: { globalValue: remoteUrl } });
  assert.strictEqual(getUrl(), localUrl, '稳定 API 的 globalValue 不等于远程值');
  configure({ hasInspect: false });
  assert.strictEqual(getUrl(), localUrl, '不提供 inspect 时照常用 get');
  configure({ inspected: undefined });
  assert.strictEqual(getUrl(), localUrl, '没有显式 URL 时不会从启动端口推导连接目标');
  configure({ inspected: { globalLocalValue: localUrl, globalRemoteValue: '' } });
  assert.strictEqual(getUrl(), localUrl, '不会用空的兼容候选替换合并 URL');

  configure({ remoteName: undefined });
  assert.strictEqual(getUrl(), localUrl, '本机不使用远程值');
  assert.deepStrictEqual(inspectedKeys, []);
  configure({ remoteName: 'wsl' });
  assert.strictEqual(getUrl(), remoteUrl, 'WSL 的设置作用域与免转发规则独立');
  configure({ remoteName: 'dev-container' });
  assert.strictEqual(getUrl(), remoteUrl, '容器同样支持远程设置');

  const explicitUrl = 'https://dsh.example.test/path?x=1#fragment';
  configure({ inspected: { globalLocalValue: localUrl, globalRemoteValue: explicitUrl } });
  assert.strictEqual(getUrl(), explicitUrl, '显式连接 URL 的协议、路径和查询保持不变');
  console.log('remote-config: all assertions passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
