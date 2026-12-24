// Adapted from botmux's MIT-licensed open-platform automation. The Feishu console
// endpoints below are internal web APIs, so every write is based on a fresh read
// and only an explicitly auto-approved revision is submitted.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_WEB_SESSION = () => path.join(os.homedir(), '.agentxray', 'feishu', 'web-session.json');
const FEISHU_ORIGIN = 'https://open.feishu.cn';
const ACCOUNTS_ORIGIN = 'https://accounts.feishu.cn';
const ASK_ORIGIN = 'https://ask.feishu.cn';
const EVENT_MODE_WS = 4;
const CALLBACK_MODE_WS = 4;
const REQUIRED_SCOPES = [
  'im:message:send_as_bot',
  'im:message.reactions:write_only',
  'im:message.p2p_msg:readonly',
  'im:message.group_at_msg:readonly',
  'im:chat:create',
];
const GROUP_MESSAGE_SCOPE = 'im:message.group_msg';
const REQUIRED_EVENTS = ['im.message.receive_v1'];
const REQUIRED_CALLBACKS = ['card.action.trigger'];

class FeishuConsoleError extends Error {
  constructor(message, code, status, payload) {
    super(message);
    this.name = 'FeishuConsoleError';
    this.code = code;
    this.status = status;
    this.payload = payload;
  }
}

class FeishuWebSessionError extends Error {
  constructor(message, reason = 'login_failed') {
    super(message);
    this.name = 'FeishuWebSessionError';
    this.reason = reason;
  }
}

const asRecord = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const unique = (values) => [...new Set(values.filter(Boolean))];
const pickString = (record, keys) => {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === 'string' && value) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return undefined;
};
const dataOf = (payload) => {
  const data = asRecord(payload).data;
  return Object.keys(asRecord(data)).length ? asRecord(data) : asRecord(payload);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function extractCsrfToken(html) {
  const match =
    String(html).match(/\bwindow\.csrfToken\s*=\s*(['"])([^'"]+)\1/) ??
    String(html).match(/\bcsrfToken\s*:\s*(['"])([^'"]+)\1/);
  return match?.[2] ?? null;
}

function extractScopeEntries(payload) {
  const out = [];
  function visit(value, bucket) {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, bucket);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const name = pickString(value, ['scope_name', 'scopeName', 'name', 'key', 'scopeKey']);
    const id = pickString(value, ['id', 'scope_id', 'scopeId', 'scopeID']);
    if (name && id) out.push({ name, id, bucket });
    for (const [key, child] of Object.entries(value)) {
      if (!child || typeof child !== 'object') continue;
      const nextBucket = /user/i.test(key) ? 'user' : /app|client|tenant/i.test(key) ? 'tenant' : bucket;
      visit(child, nextBucket);
    }
  }
  visit(payload, undefined);
  return uniqueBy(out, (entry) => `${entry.bucket}:${entry.name}:${entry.id}`);
}

function uniqueBy(values, key) {
  const seen = new Set();
  return values.filter((item) => {
    const value = key(item);
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

function extractEventState(payload) {
  const data = dataOf(payload);
  function ids(value) {
    if (!Array.isArray(value)) return [];
    return unique(
      value.map((item) => (typeof item === 'string' ? item : pickString(asRecord(item), ['id']))).filter(Boolean)
    );
  }
  function detailIds(value) {
    if (!Array.isArray(value)) return [];
    return unique(value.flatMap((group) => ids(asRecord(group).items)));
  }
  const appEvents = [...ids(data.appEvents), ...detailIds(data.appEventDetails)];
  const userEvents = [...ids(data.userEvents), ...detailIds(data.userEventDetails)];
  const events = [...ids(data.events), ...detailIds(data.eventDetails), ...appEvents, ...userEvents];
  return {
    eventMode: typeof data.eventMode === 'number' ? data.eventMode : undefined,
    events: unique(events),
    appEvents: unique(appEvents),
    userEvents: unique(userEvents),
  };
}

function extractCallbackState(payload) {
  const data = dataOf(payload);
  return {
    callbackMode: typeof data.callbackMode === 'number' ? data.callbackMode : undefined,
    callbacks: Array.isArray(data.callbacks)
      ? unique(
          data.callbacks
            .map((item) => (typeof item === 'string' ? item : pickString(asRecord(item), ['id'])))
            .filter(Boolean)
        )
      : [],
  };
}

function extractVersionList(payload) {
  const data = dataOf(payload);
  return Array.isArray(data.versions) ? data.versions.map(asRecord) : [];
}

function findDraftVersionId(payload) {
  return (
    extractVersionList(payload).find((item) => item.versionStatus === 0) &&
    pickString(
      extractVersionList(payload).find((item) => item.versionStatus === 0),
      ['versionId', 'version_id', 'id']
    )
  );
}

function nextAppVersion(payload) {
  const versions = extractVersionList(payload)
    .map((item) => pickString(item, ['appVersion']))
    .filter(Boolean)
    .map((version) => version.split('.').map((part) => Number.parseInt(part, 10)))
    .filter((parts) => parts.length === 3 && parts.every(Number.isFinite));
  if (!versions.length) return '0.0.1';
  const max = versions.reduce((a, b) => {
    for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i] ? a : b;
    return a;
  });
  return [max[0], max[1], max[2] + 1].join('.');
}

function extractVersionId(payload) {
  const root = asRecord(payload);
  const data = asRecord(root.data);
  return (
    pickString(root, ['versionId', 'version_id', 'id']) ??
    pickString(data, ['versionId', 'version_id', 'id']) ??
    pickString(asRecord(data.appVersion), ['versionId', 'version_id', 'id'])
  );
}

function isVersionCommitted(payload, versionId) {
  const item = extractVersionList(payload).find(
    (version) => pickString(version, ['versionId', 'version_id', 'id']) === versionId
  );
  return Boolean(item && typeof item.versionStatus === 'number' && item.versionStatus !== 0);
}

function predictApprovalFlow(payload) {
  const data = asRecord(asRecord(payload).data);
  const nodes = asRecord(data.applyInstanceInfo).applyNodes;
  // Some tenants return only a boolean. Explicit denial always wins,
  // and a summary must never override a supplied manual review step.
  if (data.canAutoApproval === false) return { known: true, autoApproved: false, humanApprovers: [] };
  if (data.canAutoApproval === true && nodes === undefined && payload.code === 0)
    return { known: true, autoApproved: true, humanApprovers: [] };
  const nonGates = new Set(['发起', '结束', 'Initiate', 'End']);
  const autoTypes = new Set(['自动通过', 'Auto approved']);
  if (!Array.isArray(nodes) || !nodes.length)
    return { known: false, autoApproved: false, humanApprovers: [], reason: '审批流程为空或不可识别' };
  const gates = nodes.map(asRecord).filter((node) => {
    if (nonGates.has(pickString(node, ['nodeName']) || '')) return false;
    const cc = Array.isArray(node.nodeCcUser) ? node.nodeCcUser : [];
    const users = Array.isArray(node.nodeUser) ? node.nodeUser : [];
    return !(cc.length && !users.length);
  });
  if (!gates.length)
    return { known: false, autoApproved: false, humanApprovers: [], reason: '审批流程没有可识别的关卡节点' };
  const humanApprovers = [];
  for (const gate of gates) {
    for (const entry of Array.isArray(gate.nodeUser) ? gate.nodeUser : []) {
      const name = pickString(asRecord(asRecord(entry).approver), ['name', 'enName']);
      if (name) humanApprovers.push(name);
    }
  }
  const allAuto = gates.every((gate) => autoTypes.has(pickString(gate, ['nodeType']) || ''));
  return {
    known: true,
    autoApproved: allAuto && humanApprovers.length === 0,
    humanApprovers: unique(humanApprovers),
  };
}

function parseOnlineVisibility(payload) {
  const data = asRecord(asRecord(payload).data);
  if (!data || !Object.keys(data).length) throw new Error('无法读取线上可见范围');
  function block(raw, keys, required) {
    const record = asRecord(raw);
    if (!record || Object.keys(record).length === 0) throw new Error('线上可见范围格式无法识别');
    for (const key of required) if (!(key in record)) throw new Error(`线上可见范围缺少 ${key}`);
    if (![0, 1, false, true].includes(record.isAll)) throw new Error('线上可见范围 isAll 无法识别');
    function list(collection, idKeys) {
      if (!(collection in record)) return [];
      if (!Array.isArray(record[collection])) throw new Error('线上可见范围集合格式无法识别');
      const result = record[collection].map((item) => {
        if (typeof item === 'string' || typeof item === 'number') return String(item);
        return pickString(asRecord(item), idKeys);
      });
      if (result.some((item) => !item)) throw new Error('线上可见范围条目无法识别');
      return result;
    }
    return {
      departments: list('departments', ['id', 'departmentId', 'department_id', 'open_department_id']),
      groups: keys.includes('groups')
        ? list('groups', ['id', 'groupId', 'group_id', 'chatId', 'chat_id', 'openChatId', 'open_chat_id'])
        : [],
      members: list('members', ['id', 'openId', 'open_id', 'userId', 'user_id', 'memberId', 'member_id']),
      isAll: record.isAll === 1 || record.isAll === true ? 1 : 0,
    };
  }
  if ('whiteList' in data) {
    return {
      visibleSuggest: block(
        data.whiteList,
        ['departments', 'groups', 'members', 'isAll'],
        ['departments', 'groups', 'members', 'isAll']
      ),
      blackVisibleSuggest: block(
        data.blackList,
        ['departments', 'groups', 'members', 'isAll'],
        ['departments', 'groups', 'members', 'isAll']
      ),
    };
  }
  return {
    visibleSuggest: block(data, ['departments', 'members', 'isAll'], ['departments', 'members', 'isAll']),
    blackVisibleSuggest:
      data.blackList == null
        ? { departments: [], groups: [], members: [], isAll: 0 }
        : block(
            data.blackList,
            ['departments', 'groups', 'members', 'isAll'],
            ['departments', 'groups', 'members', 'isAll']
          ),
  };
}

function parseSetCookie(header, responseUrl) {
  const url = new URL(responseUrl);
  const parts = header
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  const first = parts.shift();
  if (!first) return null;
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  const cookie = {
    name: first.slice(0, eq),
    value: first.slice(eq + 1),
    domain: url.hostname,
    path: '/',
    secure: false,
    httpOnly: false,
    hostOnly: true,
  };
  for (const part of parts) {
    const index = part.indexOf('=');
    const key = (index >= 0 ? part.slice(0, index) : part).trim().toLowerCase();
    const value = index >= 0 ? part.slice(index + 1).trim() : '';
    if (key === 'domain' && value) {
      cookie.domain = value.toLowerCase();
      cookie.hostOnly = false;
    } else if (key === 'path' && value) cookie.path = value;
    else if (key === 'secure') cookie.secure = true;
    else if (key === 'httponly') cookie.httpOnly = true;
    else if (key === 'expires') {
      const expires = Date.parse(value);
      if (Number.isFinite(expires)) cookie.expiresAt = expires;
    } else if (key === 'max-age') {
      const maxAge = Number(value);
      if (Number.isFinite(maxAge)) cookie.expiresAt = Date.now() + maxAge * 1000;
    }
  }
  return cookie;
}

function splitSetCookieHeader(header) {
  if (!header) return [];
  const result = [];
  let start = 0;
  let inExpires = false;
  for (let i = 0; i < header.length; i += 1) {
    const tail = header.slice(Math.max(0, i - 8), i + 1).toLowerCase();
    if (tail.endsWith('expires=')) inExpires = true;
    if (inExpires && header[i] === ';') inExpires = false;
    if (!inExpires && header[i] === ',') {
      result.push(header.slice(start, i).trim());
      start = i + 1;
    }
  }
  result.push(header.slice(start).trim());
  return result.filter(Boolean);
}

class CookieJar {
  constructor(cookies = []) {
    this.cookies = cookies.filter((cookie) => cookie?.name && cookie.domain).map((cookie) => ({ ...cookie }));
  }
  header(url) {
    const target = new URL(url);
    const now = Date.now();
    return this.cookies
      .filter((cookie) => {
        if (cookie.expiresAt !== undefined && cookie.expiresAt <= now) return false;
        if (cookie.secure && target.protocol !== 'https:') return false;
        const domain = cookie.domain.replace(/^\./, '').toLowerCase();
        const host = target.hostname.toLowerCase();
        if (!(cookie.hostOnly ? host === domain : host === domain || host.endsWith(`.${domain}`))) return false;
        return (
          target.pathname === cookie.path ||
          (target.pathname.startsWith(cookie.path) &&
            (cookie.path.endsWith('/') || target.pathname[cookie.path.length] === '/'))
        );
      })
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join('; ');
  }
  store(url, headers) {
    const raws =
      typeof headers.getSetCookie === 'function'
        ? headers.getSetCookie()
        : splitSetCookieHeader(headers.get('set-cookie'));
    const now = Date.now();
    for (const raw of raws) {
      const cookie = parseSetCookie(raw, url);
      if (!cookie) continue;
      const index = this.cookies.findIndex(
        (item) => item.name === cookie.name && item.domain === cookie.domain && item.path === cookie.path
      );
      if (cookie.expiresAt !== undefined && cookie.expiresAt <= now) {
        if (index >= 0) this.cookies.splice(index, 1);
      } else if (index >= 0) this.cookies[index] = cookie;
      else this.cookies.push(cookie);
    }
  }
}

async function webRequest(jar, fetcher, url, init = {}, maxRedirects = 10) {
  let current = url;
  let nextInit = init;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const headers = new Headers(nextInit.headers);
    const cookie = jar.header(current);
    if (cookie) headers.set('cookie', cookie);
    if (!headers.has('user-agent'))
      headers.set(
        'user-agent',
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131 Safari/537.36'
      );
    const response = await fetcher(current, { ...nextInit, headers, redirect: 'manual' });
    jar.store(current, response.headers);
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      const redirected = new URL(location, current).toString();
      const method = (nextInit.method || 'GET').toUpperCase();
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
        nextInit = { method: 'GET', signal: nextInit.signal, headers: new Headers() };
      }
      current = redirected;
      continue;
    }
    return { response, url: current };
  }
  throw new Error('飞书开放平台重定向次数过多');
}

async function loginFeishuWebSession({
  fetcher = fetch,
  onQrCode,
  signal,
  maxWaitMs = 120000,
  pollIntervalMs = 1500,
  wait = sleep,
}) {
  const jar = new CookieJar();
  const common = {
    'x-api-version': '1.0.28',
    'x-device-info':
      'device_id=0;device_name=Chrome;device_os=Mac;device_model=Chrome;lark_version=;channel=Release;package_name=feishu;tt_app_id=1658;is_dpop_support=true;is_iframe=false',
    'x-locale': 'zh-CN',
    'x-terminal-type': '2',
  };
  const initUrl = `${ACCOUNTS_ORIGIN}/accounts/qrlogin/init?_r=${crypto.randomBytes(4).toString('hex')}`;
  let res = await webRequest(jar, fetcher, initUrl, {
    method: 'POST',
    headers: { ...common, 'x-app-id': '12', accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ biz_type: null, redirect_uri: `${ASK_ORIGIN}/` }),
    ...(signal ? { signal } : {}),
  });
  let payload = await res.response.json().catch(() => null);
  if (payload?.code !== 0) throw new FeishuWebSessionError('无法初始化飞书网页登录', 'login_failed');
  const token = asRecord(asRecord(payload.data).step_info).token;
  const flowKey = res.response.headers.get('x-flow-key') || '';
  if (!token || !flowKey) throw new FeishuWebSessionError('飞书网页登录响应缺少 token', 'login_failed');
  await onQrCode?.({ payload: JSON.stringify({ qrlogin: { token } }), token });
  const started = Date.now();
  let lastStatus;
  while (Date.now() - started < maxWaitMs) {
    if (signal?.aborted) throw new FeishuWebSessionError('已取消网页登录', 'aborted');
    res = await webRequest(
      jar,
      fetcher,
      `${ACCOUNTS_ORIGIN}/accounts/qrlogin/polling?_r=${crypto.randomBytes(4).toString('hex')}`,
      {
        method: 'POST',
        headers: {
          ...common,
          'x-app-id': '12',
          'x-flow-key': flowKey,
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ biz_type: null }),
        ...(signal ? { signal } : {}),
      }
    );
    payload = await res.response.json().catch(() => null);
    if (payload?.code !== 0) throw new FeishuWebSessionError('飞书网页登录失败', 'login_failed');
    const step = asRecord(asRecord(payload.data).step_info);
    const nextStep = asRecord(payload.data).next_step;
    if (nextStep === 'enter_app') {
      if (step.cross_login_uri) await webRequest(jar, fetcher, step.cross_login_uri, { ...(signal ? { signal } : {}) });
      const page = await webRequest(jar, fetcher, `${ASK_ORIGIN}/`, { ...(signal ? { signal } : {}) });
      const text = await page.response.text();
      if (/qrlogin|\/login|\/accounts\//i.test(text)) throw new FeishuWebSessionError('网页登录未完成', 'login_failed');
      return jar;
    }
    if (step.status === 2 && lastStatus !== 2) await onQrCode?.({ scanned: true });
    if (step.status === 5) throw new FeishuWebSessionError('网页登录二维码已过期', 'qr_expired');
    lastStatus = step.status;
    await wait(pollIntervalMs);
  }
  throw new FeishuWebSessionError('等待飞书网页登录超时', 'timeout');
}

function loadWebSession(filePath, appId) {
  try {
    const stored = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (stored.appId !== appId || !Array.isArray(stored.cookies) || !stored.cookies.length) return null;
    return stored.cookies;
  } catch {
    return null;
  }
}

function saveWebSession(filePath, appId, cookies) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, JSON.stringify({ appId, cookies }), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, filePath);
}

async function createConsoleClient({ appId, jar, fetcher = fetch, signal }) {
  const start = `${FEISHU_ORIGIN}/app/${appId}/auth`;
  const page = await webRequest(jar, fetcher, start, { ...(signal ? { signal } : {}) });
  const html = await page.response.text();
  if (!page.response.ok || !page.url.includes(`/app/${appId}`) || /qrlogin|\/accounts\//i.test(html))
    throw new FeishuWebSessionError('飞书开放平台登录已失效', 'invalid_session');
  const csrfToken = extractCsrfToken(html);
  if (!csrfToken) throw new FeishuWebSessionError('无法读取开放平台 CSRF Token', 'missing_csrf');
  const apiOrigin = new URL(page.url).origin;
  const appHome = `${apiOrigin}/app/${appId}`;
  async function api(pathname, body = {}) {
    const response = await webRequest(jar, fetcher, `${apiOrigin}${pathname}`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/plain, */*',
        origin: apiOrigin,
        referer: appHome,
        'x-csrf-token': csrfToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    let data = null;
    try {
      data = await response.response.json();
    } catch {
      /* handled below */
    }
    if (!response.response.ok)
      throw new FeishuConsoleError(`HTTP ${response.response.status}`, data?.code, response.response.status, data);
    if (data && typeof data.code === 'number' && data.code !== 0)
      throw new FeishuConsoleError(
        data.msg || data.message || `code=${data.code}`,
        data.code,
        response.response.status,
        data
      );
    return data;
  }
  return { api, apiOrigin, appHome, cookies: () => jar.cookies.map((cookie) => ({ ...cookie })) };
}

async function getConsoleClient({
  appId,
  brand = 'feishu',
  sessionPath = DEFAULT_WEB_SESSION(),
  fetcher = fetch,
  onQrCode,
  signal,
  maxWaitMs,
  pollIntervalMs,
}) {
  if (brand !== 'feishu')
    throw new FeishuWebSessionError('自动权限管理当前只支持飞书租户 (feishu)', 'unsupported_brand');
  let jar;
  const cached = loadWebSession(sessionPath, appId);
  if (cached) {
    jar = new CookieJar(cached);
    try {
      return await createConsoleClient({ appId, jar, fetcher, signal });
    } catch (error) {
      if (!(error instanceof FeishuWebSessionError)) throw error;
    }
  }
  if (!onQrCode) throw new FeishuWebSessionError('需要扫码登录飞书开发者后台', 'needs_login');
  jar = await loginFeishuWebSession({ fetcher, onQrCode, signal, maxWaitMs, pollIntervalMs });
  const client = await createConsoleClient({ appId, jar, fetcher, signal });
  saveWebSession(
    sessionPath,
    appId,
    jar.cookies.map((cookie) => ({ ...cookie }))
  );
  return client;
}

function isUnderReview(error) {
  return error?.code === 10046 || /审核中|under review/i.test(error?.message || '');
}

async function repairWithClient(client, appId, { onStatus = () => {}, wait = sleep, groupMessages = false } = {}) {
  const changed = [];
  const consoleUrl = `https://open.feishu.cn/app/${appId}/auth`;
  try {
    const catalog = extractScopeEntries(await client.api(`/developers/v1/scope/all/${appId}`, {}));
    const tenant = catalog.filter((entry) => entry.bucket === 'tenant' || entry.bucket === undefined);
    const required = groupMessages ? [...REQUIRED_SCOPES, GROUP_MESSAGE_SCOPE] : REQUIRED_SCOPES;
    const mapped = required.map((name) => tenant.find((entry) => entry.name === name)).filter(Boolean);
    if (mapped.length !== required.length)
      return { ok: false, reason: 'scope_catalog_unavailable', message: '权限目录缺少必需权限，未修改应用。' };
    await client.api(`/developers/v1/scope/update/${appId}`, {
      clientId: appId,
      appScopeIDs: unique(mapped.map((entry) => entry.id)),
      userScopeIDs: [],
      scopeIds: [],
      operation: 'add',
      isDeveloperPanel: true,
    });
    changed.push('scopes');
    onStatus('权限已加入应用草稿，正在核对事件与回调。');
    let eventState = extractEventState(await client.api(`/developers/v1/event/${appId}`, { needEventDetail: true }));
    if (eventState.eventMode !== EVENT_MODE_WS) {
      await client.api(`/developers/v1/event/switch/${appId}`, { clientId: appId, eventMode: EVENT_MODE_WS });
      eventState = extractEventState(await client.api(`/developers/v1/event/${appId}`, { needEventDetail: true }));
      changed.push('eventMode');
    }
    const missingEvents = REQUIRED_EVENTS.filter((name) => !eventState.events.includes(name));
    if (missingEvents.length) {
      await client.api(`/developers/v1/event/update/${appId}`, {
        clientId: appId,
        operation: 'add',
        events: [],
        appEvents: missingEvents,
        userEvents: [],
        eventMode: EVENT_MODE_WS,
      });
      eventState = extractEventState(await client.api(`/developers/v1/event/${appId}`, { needEventDetail: true }));
      changed.push('events');
    }
    let callbackState = extractCallbackState(await client.api(`/developers/v1/callback/${appId}`, {}));
    if (callbackState.callbackMode !== CALLBACK_MODE_WS) {
      await client.api(`/developers/v1/callback/switch/${appId}`, { clientId: appId, callbackMode: CALLBACK_MODE_WS });
      callbackState = extractCallbackState(await client.api(`/developers/v1/callback/${appId}`, {}));
      changed.push('callbackMode');
    }
    const missingCallbacks = REQUIRED_CALLBACKS.filter((name) => !callbackState.callbacks.includes(name));
    if (missingCallbacks.length) {
      await client.api(`/developers/v1/callback/update/${appId}`, {
        clientId: appId,
        operation: 'add',
        callbacks: missingCallbacks,
        callbackMode: CALLBACK_MODE_WS,
      });
      callbackState = extractCallbackState(await client.api(`/developers/v1/callback/${appId}`, {}));
      changed.push('callbacks');
    }
    if (
      eventState.eventMode !== EVENT_MODE_WS ||
      REQUIRED_EVENTS.some((name) => !eventState.events.includes(name)) ||
      callbackState.callbackMode !== CALLBACK_MODE_WS ||
      REQUIRED_CALLBACKS.some((name) => !callbackState.callbacks.includes(name))
    )
      return {
        ok: false,
        reason: 'event_verification_failed',
        message: '事件或卡片回调写入后回读未生效，已停止发布。',
        changed,
      };

    const visibility = parseOnlineVisibility(await client.api(`/developers/v1/visible/online/${appId}`, {}));
    let versions = await client.api(`/developers/v1/app_version/list/${appId}`, {});
    let versionId = findDraftVersionId(versions);
    const reusedDraft = Boolean(versionId);
    if (!versionId) {
      const appVersion = nextAppVersion(versions);
      const created = await client.api(`/developers/v1/app_version/create/${appId}`, {
        appVersion,
        mobileDefaultAbility: 'bot',
        pcDefaultAbility: 'bot',
        changeLog: 'AgentXRay: update permissions, events and callbacks.',
        ...visibility,
      });
      versionId = extractVersionId(created);
      if (!versionId)
        return { ok: false, reason: 'version_id_missing', message: '未能确认新建版本，未发布。', changed };
    }
    const initial = predictApprovalFlow(
      await client.api(`/developers/v1/approval_nodes/get/${appId}`, {
        ...visibility,
        b2cShareSplitConfigSuggest: {
          b2cGroupChatShareEnable: false,
          b2cP2PChatShareEnable: false,
          b2cP2PChatNeedAudit: false,
        },
        versionId,
        notCalculateFlow: false,
      })
    );
    if (!initial.known)
      return { ok: false, reason: 'approval_unknown', message: '审批流程未知，未发布。', changed, versionId };
    if (!initial.autoApproved)
      return {
        ok: false,
        reason: 'human_approval_required',
        changed,
        versionId,
        visitedConsole: consoleUrl,
        message: `该版本需要企业管理员审批（${initial.humanApprovers.join('、') || '审批人未知'}），未自动提交。请到 ${consoleUrl} 处理。`,
        deferredDraft: true,
      };
    await client.api(`/developers/v1/publish/commit/${appId}/${versionId}`, { clientId: appId });
    changed.push('publish');
    let record;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      versions = await client.api(`/developers/v1/app_version/list/${appId}`, {});
      record = extractVersionList(versions).find(
        (item) => pickString(item, ['versionId', 'version_id', 'id']) === versionId
      );
      if (record && record.versionStatus !== undefined && record.versionStatus !== 0) break;
      if (attempt < 3) await wait(1500);
    }
    if (!record || record.versionStatus === 0 || !isVersionCommitted(versions, versionId))
      return {
        ok: false,
        reason: 'publish_unconfirmed',
        changed,
        versionId,
        message: '已提交，但回读仍为草稿，不能确认权限已生效。请到后台确认。',
        visitedConsole: consoleUrl,
      };
    if (record.versionStatus === 1)
      return {
        ok: false,
        reason: 'pending_review',
        changed,
        versionId,
        message: `版本 ${versionId} 已提交，正在等待企业管理员审批。通过后权限才会生效。`,
        visitedConsole: consoleUrl,
      };
    return {
      ok: true,
      changed,
      versionId,
      reusedDraft,
      autoApproved: initial.known ? initial.autoApproved : null,
      message: '权限已补齐并发布，飞书即可继续使用。',
    };
  } catch (error) {
    if (isUnderReview(error))
      return {
        ok: false,
        reason: 'app_under_review',
        changed,
        message: `应用当前有版本在审核中，配置被锁定。请到 ${consoleUrl} 查看及处理。`,
        visitedConsole: consoleUrl,
      };
    return {
      ok: false,
      reason: error?.code ? 'api_error' : 'network',
      code: error?.code,
      changed,
      message: '飞书权限自动配置失败，请检查网络、网页登录状态和应用后台。',
    };
  }
}

async function repairFeishu({
  appId,
  brand = 'feishu',
  sessionPath = DEFAULT_WEB_SESSION(),
  fetcher = fetch,
  onQrCode,
  onStatus,
  signal,
  wait = sleep,
  groupMessages = false,
} = {}) {
  if (brand !== 'feishu') return { ok: false, reason: 'unsupported_brand', message: '自动权限管理当前只支持飞书。' };
  if (!appId) return { ok: false, reason: 'missing_app_id', message: '缺少飞书应用 ID。' };
  let client;
  try {
    client = await getConsoleClient({ appId, brand, sessionPath, fetcher, onQrCode, signal });
  } catch (error) {
    return {
      ok: false,
      reason: error?.reason || 'web_login_failed',
      message: '需要登录飞书开发者后台后才能自动补齐权限。',
    };
  }
  return repairWithClient(client, appId, { onStatus, wait, groupMessages });
}

module.exports = {
  REQUIRED_SCOPES,
  GROUP_MESSAGE_SCOPE,
  FeishuConsoleError,
  FeishuWebSessionError,
  extractCsrfToken,
  extractScopeEntries,
  extractEventState,
  extractCallbackState,
  extractVersionList,
  findDraftVersionId,
  nextAppVersion,
  isVersionCommitted,
  predictApprovalFlow,
  parseOnlineVisibility,
  CookieJar,
  webRequest,
  loginFeishuWebSession,
  getConsoleClient,
  repairWithClient,
  repairFeishu,
};
