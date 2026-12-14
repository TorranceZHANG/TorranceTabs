const HTTP = new Set(['http:', 'https:']);
const PARAM = /^[^\u0000-\u001f\u007f]{1,120}$/;

export function safeHttpUrl(value) {
  if (typeof value !== 'string' || value.length > 8192) return null;
  try {
    const url = new URL(value);
    if (!HTTP.has(url.protocol) || url.username || url.password) return null;
    return url.href;
  } catch { return null; }
}

export function normalizeDedupRules(raw) {
  if (!Array.isArray(raw) || raw.length > 201) throw Error('忽略参数规则格式无效。');
  const origins = new Set();
  const groups = new Set();
  const normalized = raw.map(rule => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)
      || Object.keys(rule).some(key => !['origin', 'group', 'ignoreParams', 'mode'].includes(key))) throw Error('忽略参数规则包含未知字段。');
    const { origin, mode = 'custom' } = rule;
    if (!['full', 'all', 'custom'].includes(mode)) throw Error('去重模式无效。');
    if (Object.hasOwn(rule, 'group')) {
      if (Object.hasOwn(rule, 'origin') || typeof rule.group !== 'string' || !rule.group.trim()
        || rule.group !== rule.group.trim() || groups.has(rule.group)) throw Error('请填写不重复的标签组名，首尾不能有空格。');
      groups.add(rule.group);
    } else if (origin !== '*') {
      let parsed;
      try { parsed = new URL(origin); } catch { throw Error('去重规则的站点无效。'); }
      if (!HTTP.has(parsed.protocol) || parsed.origin !== origin) throw Error('网站来源必须是精确的 HTTP(S) origin。');
    } else if (!Object.hasOwn(rule, 'mode')) throw Error('全局规则必须指定去重模式。');
    if (origin && origins.has(origin)) throw Error('同一站点只能配置一条去重规则。');
    if (origin) origins.add(origin);
    if (!Array.isArray(rule.ignoreParams) || rule.ignoreParams.length > 30) throw Error('忽略参数列表格式无效。');
    const seen = new Set();
    const ignoreParams = rule.ignoreParams.map(value => {
      if (typeof value !== 'string' || !PARAM.test(value) || seen.has(value)) throw Error('忽略参数名无效或重复。');
      seen.add(value);
      return value;
    });
    if (mode !== 'custom' && ignoreParams.length) throw Error('仅自定义模式可指定参数。');
    if (rule.group) return { group: rule.group, mode, ignoreParams };
    // Preserve the original representation of custom site rules in backups.
    return mode === 'custom' && origin !== '*' ? { origin, ignoreParams } : { origin, mode, ignoreParams };
  });
  if (groups.size > 100) throw Error('最多配置 100 个标签组。');
  if (origins.size - Number(origins.has('*')) > 100) throw Error('最多配置 100 个网站。');
  return normalized;
}

export function canonicalUrl(raw, rules = [], groupName = null) {
  if (!safeHttpUrl(raw)) return null;
  const url = new URL(raw);
  const rule = (groupName && rules.find(item => item.group === groupName))
    || rules.find(item => item?.origin === url.origin) || rules.find(item => item?.origin === '*');
  if (!rule || rule.mode === 'full' || (rule.mode !== 'all' && !rule.ignoreParams?.length)) return raw;
  const hashAt = raw.indexOf('#');
  const beforeHash = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
  const hash = hashAt >= 0 ? raw.slice(hashAt) : '';
  const queryAt = beforeHash.indexOf('?');
  if (queryAt < 0) return raw;
  if (rule.mode === 'all') return beforeHash.slice(0, queryAt) + hash;
  const ignored = new Set(rule.ignoreParams);
  let removed = false;
  const kept = beforeHash.slice(queryAt + 1).split('&').filter(pair => {
    const encodedName = pair.slice(0, pair.indexOf('=') < 0 ? pair.length : pair.indexOf('='));
    let name;
    try { name = decodeURIComponent(encodedName.replace(/\+/g, ' ')); } catch { return true; }
    if (!ignored.has(name)) return true;
    removed = true;
    return false;
  });
  if (!removed) return raw;
  return `${beforeHash.slice(0, queryAt)}${kept.length ? `?${kept.join('&')}` : ''}${hash}`;
}

// Dedicated group policies form separate buckets, even when a raw URL
// without a query happens to match another group's stripped URL.
export function duplicateKey(raw, rules = [], groupName = null) {
  const group = groupName && rules.some(rule => rule.group === groupName) ? groupName : null;
  const url = canonicalUrl(raw, rules, group);
  return url === null ? null : JSON.stringify([group, url]);
}

export function cleanupKey(tab, rules, groups, allowlist) {
  if (tab.incognito || tab.pendingUrl || tab.status === 'loading' || (Number.isInteger(tab.splitViewId) && tab.splitViewId >= 0)) return null;
  const group = groups.get(tab.groupId);
  if (tab.groupId >= 0 && (!group || group.shared || group.windowId !== tab.windowId)) return null;
  if (!safeHttpUrl(tab.url) || allowlist.includes(new URL(tab.url).origin)) return null;
  return duplicateKey(tab.url, rules, group?.title);
}

export function ruleScope(rule) {
  return rule.group ? 'group:' + rule.group : rule.origin;
}

export const identityForUrl = canonicalUrl;
export function identityForTab(tab, rules = []) {
  return tab && !tab.incognito && Number.isInteger(tab.id) ? canonicalUrl(tab.url, rules) : null;
}
export function sameUrlIdentity(left, right, rules = []) {
  const a = canonicalUrl(left, rules);
  return a !== null && a === canonicalUrl(right, rules);
}

// Inheritance removes the named override. A renamed or deleted prefix may
// still have open tabs in its former group, so preserve unlisted names.
export function mergeGroupRules(rules, settings, overrides) {
  const names = new Set(settings.rules.map(rule => rule.group));
  const byName = new Map(normalizeDedupRules(overrides).map(rule => [rule.group, rule]));
  for (const name of byName.keys()) {
    if (!names.has(name)) throw Error('只能编辑表单中的标签组去重规则。');
  }
  const next = [];
  for (const rule of rules) {
    if (!names.has(rule.group)) next.push(rule);
    else if (byName.has(rule.group)) {
      next.push(byName.get(rule.group));
      byName.delete(rule.group);
    }
  }
  return normalizeDedupRules([...next, ...byName.values()]);
}
