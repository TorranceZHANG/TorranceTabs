import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanupKey, canonicalUrl, normalizeDedupRules, safeHttpUrl } from '../url-identity.js';

test('默认保持完整原字符串，只有精确origin规则删除指定参数', () => {
  const raw = 'https://example.com/p?keep=a%20b&utm_source=x&keep2=a+b&utm_source=y#frag';
  assert.equal(canonicalUrl(raw), raw);
  const rules = normalizeDedupRules([{ origin: 'https://example.com', ignoreParams: ['utm_source'] }]);
  assert.equal(canonicalUrl(raw, rules), 'https://example.com/p?keep=a%20b&keep2=a+b#frag');
  assert.equal(canonicalUrl('https://other.example/?utm_source=x', rules), 'https://other.example/?utm_source=x');
});

test('参数名按表单编码解码判断，非选定片段顺序编码与重复项不变', () => {
  const rules = normalizeDedupRules([{ origin: 'https://example.com', ignoreParams: ['track id'] }]);
  const raw = 'https://example.com/?x=1&track+id=a&x=2&track%20id=b&bad%ZZ=3#x';
  assert.equal(canonicalUrl(raw, rules), 'https://example.com/?x=1&x=2&bad%ZZ=3#x');
});

test('拒绝凭据、危险协议、重复origin与未知schema字段', () => {
  assert.equal(safeHttpUrl('javascript:alert(1)'), null);
  assert.equal(safeHttpUrl('https://user:pass@example.com/'), null);
  assert.throws(() => normalizeDedupRules([{ origin: 'https://example.com', ignoreParams: [], extra: true }]), /未知/);
  assert.throws(() => normalizeDedupRules([
    { origin: 'https://example.com', ignoreParams: [] }, { origin: 'https://example.com', ignoreParams: ['x'] },
  ]), /只能配置一条/);
});

test('全局忽略仅移除查询串，保留原始路径、片段和片段内问号，网站覆盖优先', () => {
  const rules = normalizeDedupRules([
    { origin: '*', mode: 'all', ignoreParams: [] },
    { origin: 'https://id.test', mode: 'full', ignoreParams: [] },
    { origin: 'https://old.test', ignoreParams: ['spm'] },
    { origin: 'https://empty.test', ignoreParams: [] },
  ]);
  for (const suffix of ['', '?', '?a=1&a=2', '?bad%ZZ&x=?']) {
    assert.equal(canonicalUrl('https://a.test/p%2Fq' + suffix + '#route?x=2', rules), 'https://a.test/p%2Fq#route?x=2');
  }
  for (const site of ['id', 'empty']) {
    const raw = 'https://' + site + '.test/p?id=1';
    assert.equal(canonicalUrl(raw, rules), raw);
  }
  assert.equal(canonicalUrl('https://old.test/?spm=2&id=3', rules), 'https://old.test/?id=3');
  assert.equal(canonicalUrl('https://id.test:8443/?id=1', rules), 'https://id.test:8443/');
});

test('全局自定义支持本站全部忽略，无法保存无效模式或重复全局规则', () => {
  const global = { origin: '*', mode: 'custom', ignoreParams: ['spm'] };
  const rules = normalizeDedupRules([{ origin: 'https://a.test', mode: 'all', ignoreParams: [] }, global]);
  assert.equal(canonicalUrl('https://b.test/?id=1&spm=2#p', rules), 'https://b.test/?id=1#p');
  assert.equal(canonicalUrl('https://a.test/?id=1&spm=2#p', rules), 'https://a.test/#p');
  assert.throws(() => normalizeDedupRules([global, global]));
  assert.throws(() => normalizeDedupRules([{ ...global, mode: 'unknown' }]));
  assert.throws(() => normalizeDedupRules([{ ...global, mode: 'all' }]));
});

test('组覆盖精确站点，站点覆盖全局，拒绝含糊或重复组名', () => {
  const group = { group: 'Work', mode: 'all', ignoreParams: [] };
  const rules = normalizeDedupRules([group, { origin: 'https://a.test', mode: 'full', ignoreParams: [] },
    { origin: '*', mode: 'custom', ignoreParams: ['x'] }]);
  const url = 'https://a.test/?x=1&id=2#doc';
  assert.equal(canonicalUrl(url, rules, 'Work'), 'https://a.test/#doc');
  assert.equal(canonicalUrl(url, rules, 'Other'), url);
  assert.equal(canonicalUrl(url.replace('a.test', 'b.test'), rules), 'https://b.test/?id=2#doc');
  assert.throws(() => normalizeDedupRules([group, group]));
  assert.throws(() => normalizeDedupRules([{ ...group, origin: '*' }]));
});

test('面板统计按组去重并排除不可清理标签', () => {
  const rules = [{ group: 'Work', mode: 'all', ignoreParams: [] }];
  const groups = new Map([[1, { title: 'Work', windowId: 1 }], [2, { shared: true, windowId: 1 }]]);
  const key = changes => cleanupKey({ url: 'https://a.test/?a', groupId: 1, windowId: 1, ...changes }, rules, groups, []);
  assert.equal(key({}), key({ url: 'https://a.test/?b' }));
  assert.notEqual(key({}), key({ groupId: -1, url: 'https://a.test/' }));
  for (const changes of [{ groupId: 2 }, { groupId: 3 }, { splitViewId: 0 }, { status: 'loading' }]) {
    assert.equal(key(changes), null);
  }
});
