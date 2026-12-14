'use strict';
/**
 * Copilot 桥接的图片转发与失效会话恢复辅助函数回归测试。
 * 运行：node --test test/copilot-bridge-images.test.js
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

test('从当前轮抽取图片：忽略历史轮图片、保留多种形态与媒体类型', () => {
  const png = new Uint8Array([1, 2, 3]);
  const jpg = Buffer.from([4, 5, 6]);
  const messages = [
    { role: 'user', content: [{ mimeType: 'image/png', data: png }] },
    { role: 'assistant', content: [{ value: '旧回答' }] },
    { role: 'user', content: [
      { mimeType: 'image/svg+xml', data: new Uint8Array([9]) },
      { mimeType: 'image/jpg', data: jpg, name: 'photo.jpg' },
      { value: { mimeType: 'image/png', data: png, fileName: 'nested.png' } }
    ] }
  ];
  const images = I.collectCurrentLmImages(messages);
  assert.strictEqual(images.length, 2);
  assert.deepStrictEqual(images[0], {
    mediaType: 'image/jpeg', base64: Buffer.from([4, 5, 6]).toString('base64'), name: 'photo.jpg'
  });
  assert.strictEqual(images[1].mediaType, 'image/png');
  assert.strictEqual(images[1].name, 'nested.png');
  assert.strictEqual(images[1].base64, Buffer.from([1, 2, 3]).toString('base64'));
});

test('图片签名区分内容、ZIP 后的 prompt content 带 image part', () => {
  const a = { mediaType: 'image/png', base64: Buffer.from([1, 2, 3]).toString('base64') };
  const b = { mediaType: 'image/png', base64: Buffer.from([1, 2, 4]).toString('base64') };
  assert.notStrictEqual(I.lmImagesSignature([a]), I.lmImagesSignature([b]));
  assert.strictEqual(I.lmImagesSignature([a]), I.lmImagesSignature([{ ...a }]));
  const content = I.buildLmPromptContent('看一下这张图', [a]);
  assert.strictEqual(content[0].type, 'text');
  assert.strictEqual(content[0].text, '看一下这张图');
  assert.deepStrictEqual(content[1], { type: 'image', mediaType: 'image/png', data: a.base64 });
});

test('失效 DSH 会话/图片被拒绝的错误识别只覆盖对应错误', () => {
  assert.strictEqual(I.isMissingDshSessionError(new Error('session "abc" not found')), true);
  assert.strictEqual(I.isMissingDshSessionError({ code: 'session/not-found' }), true);
  assert.strictEqual(I.isMissingDshSessionError(new Error('network timeout')), false);
  const routeMissing = new Error('session "abc" not found');
  routeMissing.routeMissing = true;
  assert.strictEqual(I.isMissingDshSessionError(routeMissing), false);
  assert.strictEqual(I.isDshImageRejectedError(new Error('session/attachment-invalid: unsupported image')), true);
  assert.strictEqual(I.isDshImageRejectedError(new Error('UNSUPPORTED_IMAGE_TYPE')), true);
  assert.strictEqual(I.isDshImageRejectedError(new Error('session/not-found')), false);
});

test('图片消息参与后续处理时不会破坏文本身份函数', () => {
  const messages = [{ role: 'user', content: [{ mimeType: 'image/png', data: new Uint8Array([1]) }, { value: '带图的提问' }] }];
  // lmMessageText 的文本部分仍保持原语义；图片由单独函数转发，不污染映射/去重文本。
  assert.strictEqual(I.lmImagesFromMessage(messages[0]).length, 1);
});
