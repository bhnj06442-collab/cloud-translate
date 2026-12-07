'use strict';
// 表情符号专项：翻译线路丢掉 emoji 时补回、emoji 不参与误判、字符计数按码点。
const test = require('node:test');
const assert = require('node:assert');
const { keepEmoji, emojiOf, countChars } = require('./translator-engine.js');

test('表情符号保留', async (t) => {
  await t.test('译文丢失表情时补回原文表情', () => {
    assert.strictEqual(keepEmoji('今晚吃火锅 😂🎉', 'Hotpot tonight'), 'Hotpot tonight 😂🎉');
  });

  await t.test('译文已保留表情时不重复追加', () => {
    assert.strictEqual(keepEmoji('今晚吃火锅 😂', 'Hotpot tonight 😂'), 'Hotpot tonight 😂');
  });

  await t.test('原文没有表情时不改动译文', () => {
    assert.strictEqual(keepEmoji('今晚吃火锅', 'Hotpot tonight'), 'Hotpot tonight');
  });

  await t.test('纯表情文案原样保留', () => {
    assert.strictEqual(keepEmoji('😂😂😂', '😂😂😂'), '😂😂😂');
  });

  await t.test('空译文不追加表情', () => {
    assert.strictEqual(keepEmoji('哈哈 😂', '   '), '   ');
  });

  await t.test('识别组合表情与肤色修饰', () => {
    assert.deepStrictEqual(emojiOf('好 👍🏽 耶 👨‍👩‍👧'), ['👍🏽', '👨‍👩‍👧']);
    assert.strictEqual(keepEmoji('全家 👨‍👩‍👧 出发', 'Family trip'), 'Family trip 👨‍👩‍👧');
  });

  await t.test('字符额度按码点计数，表情算一个字符', () => {
    assert.strictEqual(countChars('😂'), 1);
    assert.strictEqual(countChars('你好 😂'), 4);
  });
});
