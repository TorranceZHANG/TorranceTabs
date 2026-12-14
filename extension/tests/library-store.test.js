import test from 'node:test';
import assert from 'node:assert/strict';
import { createLibraryStore, createLocalWriteQueue } from '../library-store.js';

const rule = (prefix, group = '组', color = 'blue') => ({ prefix, group, color, enabled: true });
const workspace = (id, name, url = 'https://example.com/') => ({ id, name, savedAt: 1,
  windows: [{ tabs: [{ url, title: name, pinned: false, index: 0, group: null }] }] });
function fixture() {
  const data = { settings: { enabled: false, duplicatePromptEnabled: true, rules: [rule('https://a.test/')] },
    readingList: [{ id: 'r1', url: 'https://read.test/', title: '本机', savedAt: 1 }],
    library: { schemaVersion: 1, revision: 3, favorites: [{ name: '本机', url: 'https://fav.test/' }, null, null],
      dedupRules: [{ origin: 'https://example.com', ignoreParams: ['local'] }], workspaces: [workspace('w1', '本机工作区')] } };
  const session = {};
  const sets = [];
  const area = state => ({ async get(defaults) { return structuredClone({ ...defaults, ...state }); },
    async set(values) { Object.assign(state, structuredClone(values)); }, async remove(key) { delete state[key]; } });
  const local = area(data);
  const originalSet = local.set;
  local.set = async values => { sets.push(structuredClone(values)); await originalSet(values); };
  const api = { storage: { local, session: area(session) } };
  return { data, sets, store: createLibraryStore(api, createLocalWriteQueue(), () => 100) };
}
function backup() {
  return { schemaVersion: 1, exportedAt: 10,
    settings: { enabled: true, duplicatePromptEnabled: false, rules: [rule('https://a.test/', '另一组', 'red'),
      rule('https://b.test/', '新增组'), rule('https://c.test/', '组', 'red')] },
    readingList: [{ id: 'foreign', url: 'https://read.test/', title: '导入', savedAt: 2 },
      { id: 'r2', url: 'https://new.test/', title: '新增', savedAt: 2 }],
    favorites: [{ name: '导入', url: 'https://fav.test/new' }, { name: '二', url: 'https://two.test/' }, null],
    dedupRules: [{ origin: 'https://example.com', ignoreParams: ['foreign'] },
      { origin: 'https://new.test', ignoreParams: ['utm'] }],
    workspaces: [workspace('w1', '导入工作区'), workspace('w2', '新增工作区', 'https://two.test/')] };
}

test('快捷提醒开关串行更新最新设置，保留已提交的分组规则并校验布尔值', async () => {
  const { data, store } = fixture();
  const saved = store.saveSettings({ enabled: true, rules: [rule('https://latest.test/')] });
  const toggled = store.setDuplicatePromptEnabled(false);
  await Promise.all([saved, toggled]);
  assert.equal(data.settings.enabled, true);
  assert.equal(data.settings.duplicatePromptEnabled, false);
  assert.deepEqual(data.settings.rules.map(item => item.prefix), ['https://latest.test/']);
  await store.setDuplicatePromptEnabled(true);
  assert.equal(data.settings.duplicatePromptEnabled, true);
  await assert.rejects(store.setDuplicatePromptEnabled('false'), /布尔值/);
  assert.equal(data.settings.duplicatePromptEnabled, true);
});

test('merge只添加缺少项，所有冲突保留本机且设置开关不变', async () => {
  const { data, sets, store } = fixture();
  const input = backup();
  const preview = await store.previewConfig(input, 'merge');
  for (const section of ['favorites', 'readingList', 'dedupRules', 'workspaces']) {
    assert.ok(preview.conflicts.some(item => item.section === section));
  }
  assert.ok(preview.conflicts.filter(item => item.section === 'settings.rules').length >= 2);
  await store.importConfig(preview.token, input);
  assert.equal(sets.length, 1);
  assert.equal(data.settings.enabled, false);
  assert.equal(data.settings.duplicatePromptEnabled, true);
  assert.deepEqual(data.settings.rules.map(item => item.prefix), ['https://a.test/', 'https://b.test/']);
  assert.equal(data.readingList.find(item => item.url === 'https://read.test/').title, '本机');
  assert.equal(data.library.favorites[0].name, '本机');
  assert.equal(data.library.favorites[1].name, '二');
  assert.deepEqual(data.library.dedupRules.find(item => item.origin === 'https://example.com').ignoreParams, ['local']);
  assert.equal(data.library.workspaces.find(item => item.id === 'w1').name, '本机工作区');
  assert.ok(data.library.workspaces.some(item => item.id === 'w2'));
});

test('禁用规则的同名组颜色冲突也保留本机配置', async () => {
  const { data, store } = fixture();
  const input = backup();
  input.settings.rules = [{ ...rule('https://disabled.test/', '组', 'red'), enabled: false }];
  input.readingList = [];
  input.favorites = [null, null, null];
  input.dedupRules = [];
  input.workspaces = [];
  const preview = await store.previewConfig(input, 'merge');
  assert.ok(preview.conflicts.some(item => item.section === 'settings.rules'));
  await store.importConfig(preview.token, input);
  assert.equal(data.settings.rules.some(item => item.prefix === 'https://disabled.test/'), false);
});

test('preview token跨worker持久且绑定输入与完整底层快照', async () => {
  const first = fixture();
  const input = backup();
  const preview = await first.store.previewConfig(input, 'replace');
  first.data.settings = { ...first.data.settings, enabled: true };
  await assert.rejects(first.store.importConfig(preview.token, input), /其他页面修改/);
  const changed = structuredClone(input);
  changed.favorites[1].name = '篡改';
  await assert.rejects(first.store.importConfig(preview.token, changed), /文件已变化/);
  assert.equal(first.sets.length, 0);
});

test('library revision阻止覆盖，备份严格拒绝未知字段和危险URL', async () => {
  const { store } = fixture();
  await assert.rejects(store.saveLibrary({ baseRevision: 2, favorites: [null, null, null], dedupRules: [] }), /重新读取/);
  const unknown = backup(); unknown.settings.extra = true;
  await assert.rejects(store.previewConfig(unknown, 'merge'), /未知字段/);
  const dangerous = backup(); dangerous.favorites[1].url = 'javascript:alert(1)';
  await assert.rejects(store.previewConfig(dangerous, 'replace'), /网址无效/);
});

test('合并后的整体再次校验数量限制，重复reading id不会产生损坏状态', async () => {
  const full = fixture();
  full.data.library.workspaces = Array.from({ length: 100 }, (_, index) => workspace(`w${index}`, `空间${index}`));
  const extra = backup();
  extra.workspaces = [workspace('new-space', '新增')];
  await assert.rejects(full.store.previewConfig(extra, 'merge'), /工作区数量超过限制/);

  const duplicate = fixture();
  const input = backup();
  input.readingList = [{ id: 'r1', url: 'https://different.test/', title: 'ID冲突', savedAt: 2 }];
  input.workspaces = [];
  const preview = await duplicate.store.previewConfig(input, 'merge');
  assert.ok(preview.conflicts.some(item => item.section === 'readingList' && item.key === 'r1'));
  await duplicate.store.importConfig(preview.token, input);
  assert.equal(duplicate.data.readingList.some(item => item.url === 'https://different.test/'), false);
});

test('旧readingList长标题可读取保留，但导出超出现行schema时明确拒绝', async () => {
  const { data, store } = fixture();
  data.readingList[0].title = '旧'.repeat(400);
  assert.equal((await store.getLibrary()).revision, 3);
  await assert.rejects(store.exportConfig(), /标题无效/);
});

test('合并备份保留隐式完整模式，覆盖导入和导出保留全局与网站覆盖', async () => {
  const { store } = fixture();
  const input = await store.exportConfig();
  input.dedupRules = [{ origin: '*', mode: 'all', ignoreParams: [] },
    { origin: 'https://id.test', mode: 'full', ignoreParams: [] }];
  const merged = await store.previewConfig(input, 'merge');
  assert.ok(merged.conflicts.some(item => item.section === 'dedupRules' && item.key === '*'));
  await store.importConfig(merged.token, input);
  assert.equal((await store.getLibrary()).dedupRules.some(item => item.origin === '*'), false);
  const replace = await store.previewConfig(input, 'replace');
  await store.importConfig(replace.token, input);
  assert.deepEqual((await store.exportConfig()).dedupRules, input.dedupRules);
});

test('组规则备份合并保留同名本机规则及其他组', async () => {
  const { store, data } = fixture();
  const local = { group: 'Work', mode: 'full', ignoreParams: [] };
  data.library.dedupRules.push(local);
  const input = await store.exportConfig();
  const other = { group: 'Other', mode: 'all', ignoreParams: [] };
  input.dedupRules = [{ ...local, mode: 'all' }, other];
  const merged = await store.previewConfig(input, 'merge');
  await store.importConfig(merged.token, input);
  assert.deepEqual((await store.exportConfig()).dedupRules.filter(rule => rule.group), [local, other]);
});

test('一次保存分组和去重，保留其他组、网站与常用入口，允许恢复继承', async () => {
  const { store, data, sets } = fixture();
  const manual = { group: 'Manual', mode: 'full', ignoreParams: [] };
  const work = { group: 'Work', mode: 'all', ignoreParams: [] };
  data.library.dedupRules.push(manual);
  const original = structuredClone(data.library);
  const settings = { enabled: true, rules: [rule('https://a.test/', 'Work'), rule('https://b.test/', 'Work')] };
  const edit = { baseSettings: data.settings, baseGroups: [manual], overrides: [work] };
  await store.saveSettings(settings, edit);
  assert.equal(sets.length, 1);
  assert.deepEqual(Object.keys(sets[0]).sort(), ['library', 'settings']);
  assert.deepEqual(data.library, { ...original, revision: 4, dedupRules: [...original.dedupRules, work] });
  await assert.rejects(store.saveSettings(settings, edit), /其他页面/);
  await store.saveSettings(settings, { baseSettings: settings, baseGroups: [manual, work], overrides: [] });
  assert.deepEqual(data.library, { ...original, revision: 5 });
});

test('工具箱并发改组或非法覆盖拒绝整次写入，无关网站更改保留', async () => {
  const { store, data, sets } = fixture();
  const edit = { baseSettings: data.settings, baseGroups: [], overrides: [] };
  const manual = { group: 'Other', mode: 'all', ignoreParams: [] };
  data.library.dedupRules.push(manual);
  await assert.rejects(store.saveSettings(data.settings, edit), /其他页面/);
  edit.baseGroups = [manual];
  await assert.rejects(store.saveSettings(data.settings, { ...edit, overrides: [manual] }), /表单/);
  assert.equal(sets.length, 0);
  data.library.dedupRules.unshift({ origin: '*', mode: 'all', ignoreParams: [] });
  await store.saveSettings(data.settings, edit);
  assert.deepEqual(Object.keys(sets[0]), ['settings']);
  assert.equal(data.library.dedupRules[0].origin, '*');
});
