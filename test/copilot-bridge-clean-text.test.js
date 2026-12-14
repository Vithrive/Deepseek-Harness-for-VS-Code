'use strict';
/**
 * Copilot 桥接的问答文本清洗回归测试：
 * - 普通续聊发给 DSH 的 prompt 不带「用户：」前缀；
 * - 带历史上下文时才使用「【历史对话上下文】/【当前提问】」结构；
 * - DSH 答案使用不可见产地标记，旧的可见 ⏳ 前缀仍能兼容清理。
 * 运行：node --test test/copilot-bridge-clean-text.test.js
 */
const assert = require('assert');
const Module = require('module');
const path = require('path');
const test = require('node:test');

const vscodeStub = {
  workspace: { getConfiguration: () => ({ get: (k, d) => d }), workspaceFolders: [] },
  env: {}, window: {}, commands: { registerCommand: () => ({ dispose() {} }) },
  Uri: { parse: (u) => ({ toString: () => u }) },
  lm: { registerLanguageModelChatProvider: () => ({ dispose() {} }) }
};
const origLoad = Module._load;
let I;
try {
  Module._load = function (request) {
    if (request === 'vscode') return vscodeStub;
    return origLoad.apply(this, arguments);
  };
  I = require(path.join(__dirname, '..', 'extension.js')).__internals;
} finally {
  Module._load = origLoad;
}

test('普通续聊：只发当前提问，不带「用户：」前缀', () => {
  const messages = [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一答' },
    { role: 'user', content: '第二问' }
  ];
  // blocks 里包含历史助手时使用上下文结构；当前提问本身保持干净。
  const text = I.buildDshTaskText(messages, { markForeignAssistant: true });
  assert.ok(text.includes('【历史对话上下文】'));
  assert.ok(text.includes('【当前提问】\n第二问'));
  assert.strictEqual(text.includes('【当前提问】\n用户：'), false);
  // 只有当前用户问题时完全不包装。
  assert.strictEqual(I.buildDshTaskText([{ role: 'user', content: '只问一句' }]), '只问一句');
});

test('历史上下文：其他模型回答有清晰标签，当前问题不被前缀污染', () => {
  const messages = [
    { role: 'user', content: '历史问题' },
    { role: 'assistant', content: '其他模型回答' },
    { role: 'user', content: '当前问题' }
  ];
  const text = I.buildDshTaskText(messages, { markForeignAssistant: true });
  assert.ok(text.includes('【其他模型回答】\n其他模型回答'));
  assert.ok(text.includes('用户：\n历史问题'));
  assert.ok(text.endsWith('【当前提问】\n当前问题'));
  const noMark = I.buildDshTaskText(messages, { markForeignAssistant: false });
  assert.strictEqual(noMark.includes('【其他模型回答】'), false);
});

test('不可见 DSH 答案标记：不进入可见文本，旧可见标记仍兼容', () => {
  assert.ok(I.DSH_ANSWER_MARKER.length > 0);
  assert.ok(/^[\u200B\u2063]+$/.test(I.DSH_ANSWER_MARKER)); // 全为不可见字符
  const msg = { role: 'assistant', content: I.DSH_ANSWER_MARKER + '干净的回答' };
  assert.strictEqual(I.isDshProducedAnswer(msg), true);
  assert.strictEqual(I.lmMessageText(msg), '助手：干净的回答');
  const legacy = { role: 'assistant', content: '⏳ 已提交给 DeepSeek Harness（x），正在执行…\n\n旧回答' };
  assert.strictEqual(I.isDshProducedAnswer(legacy), true);
  assert.strictEqual(I.lmMessageText(legacy), '助手：旧回答');
});

test('DSH 多步骤正文回写会去掉外层空白，避免多余前后缀空行', () => {
  const texts = [];
  const progress = { report: (part) => texts.push(part && part.value ? part.value : '') };
  I.applyDshEvents([
    { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '  第一段  ' }] } } },
    { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '\n第二段\n' }] } } },
    { seq: 3, type: 'turn/end', data: { reason: { kind: 'completed' } } }
  ], {}, progress);
  assert.deepStrictEqual(texts, ['第一段', '\n\n第二段']);
});
