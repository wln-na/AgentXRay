const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  REQUIRED_SCOPES,
  extractScopeEntries,
  predictApprovalFlow,
  parseOnlineVisibility,
  nextAppVersion,
  findDraftVersionId,
  repairWithClient,
  getConsoleClient,
} = require('../lib/feishu-permissions');

const flow = (nodes) => ({ code: 0, data: { applyInstanceInfo: { applyNodes: nodes } } });
const visibility = {
  code: 0,
  data: {
    whiteList: { departments: ['d1'], groups: [], members: ['ou_owner'], isAll: 1 },
    blackList: { departments: [], groups: [], members: ['ou_blocked'], isAll: 0 },
  },
};

function harness(options = {}) {
  const state = {
    eventMode: 1,
    events: [],
    callbackMode: 1,
    callbacks: [],
    versions: [{ versionId: 'live', appVersion: '1.0.0', versionStatus: 2 }],
    versionStatusAfterCommit: options.versionStatusAfterCommit ?? 2,
    human: options.human ?? false,
    unreviewable: options.unreviewable ?? false,
    stayDraft: options.stayDraft ?? false,
  };
  const calls = [];
  const scopeNames = [...REQUIRED_SCOPES, ...(options.includeGroup ? ['im:message.group_msg'] : [])];
  const api = async (pathname, body) => {
    calls.push({ pathname, body });
    if (pathname.includes('/scope/all/')) {
      return {
        code: 0,
        data: {
          appScopeList: [...scopeNames, 'other:scope'].map((name) => ({ id: `t_${name}`, name })),
          userScopeList: scopeNames.map((name) => ({ id: `u_${name}`, name })),
        },
      };
    }
    if (pathname.includes('/scope/update/')) {
      if (options.underReview) throw Object.assign(new Error('under review'), { code: 10046 });
      return { code: 0 };
    }
    if (pathname === `/developers/v1/event/${'cli_x'}`) {
      return {
        code: 0,
        data: { eventMode: state.eventMode, appEventDetails: [{ items: state.events.map((id) => ({ id })) }] },
      };
    }
    if (pathname.includes('/event/switch/')) {
      state.eventMode = body.eventMode;
      return { code: 0 };
    }
    if (pathname.includes('/event/update/')) {
      state.events.push(...(body.appEvents || []));
      return { code: 0 };
    }
    if (pathname === `/developers/v1/callback/${'cli_x'}`) {
      return { code: 0, data: { callbackMode: state.callbackMode, callbacks: state.callbacks } };
    }
    if (pathname.includes('/callback/switch/')) {
      state.callbackMode = body.callbackMode;
      return { code: 0 };
    }
    if (pathname.includes('/callback/update/')) {
      state.callbacks.push(...(body.callbacks || []));
      return { code: 0 };
    }
    if (pathname.includes('/visible/online/')) return options.visibility ?? visibility;
    if (pathname.includes('/app_version/list/'))
      return { code: 0, data: { versions: state.versions.map((v) => ({ ...v })) } };
    if (pathname.includes('/app_version/create/')) {
      if (options.createError) throw new Error('create failed');
      state.created = body;
      state.versions.push({ versionId: 'v-new', appVersion: body.appVersion, versionStatus: 0 });
      return { code: 0, data: { versionId: 'v-new' } };
    }
    if (pathname.includes('/approval_nodes/get/')) {
      if (state.unreviewable) return { code: 0, data: {} };
      return flow(
        state.human
          ? [{ nodeName: '安全审批', nodeType: '人工审批', nodeUser: [{ approver: { name: '管理员' } }] }]
          : [
              { nodeName: '发起', nodeType: '', nodeUser: [{ approver: { name: '创建者' } }] },
              { nodeName: '自动通过', nodeType: '自动通过' },
              { nodeName: '结束' },
            ]
      );
    }
    if (pathname.includes('/publish/commit/')) {
      if (state.stayDraft) return { code: 0, data: { isOk: true } };
      const version = state.versions.find((v) => pathname.endsWith(v.versionId));
      if (version) version.versionStatus = state.versionStatusAfterCommit;
      return { code: 0 };
    }
    throw new Error(`unexpected API ${pathname}`);
  };
  return { state, calls, client: { api } };
}

test('required scopes map to tenant ids only and preserve visibility', () => {
  const entries = extractScopeEntries({
    data: { appScopeList: [{ id: '1', name: 'im:chat:create' }], userScopeList: [{ id: '2', name: 'im:chat:create' }] },
  });
  assert.deepEqual(
    entries.map((x) => x.bucket),
    ['tenant', 'user']
  );
  const parsed = parseOnlineVisibility(visibility);
  assert.deepEqual(parsed.visibleSuggest.members, ['ou_owner']);
  assert.deepEqual(parsed.blackVisibleSuggest.members, ['ou_blocked']);
});

test('approval prediction only trusts auto node types and ignores CC', () => {
  assert.equal(predictApprovalFlow(flow([{ nodeName: '自动通过', nodeType: '自动通过' }])).autoApproved, true);
  assert.equal(
    predictApprovalFlow(flow([{ nodeName: '人工', nodeType: '', nodeUser: [{ approver: { name: 'A' } }] }]))
      .autoApproved,
    false
  );
  assert.equal(predictApprovalFlow(flow([{ nodeName: '抄送', nodeCcUser: [{}] }])).known, false);
  assert.equal(predictApprovalFlow({ code: 0, data: {} }).autoApproved, false);
});

test('versions choose highest semver and reuse uncommitted draft', () => {
  const list = {
    code: 0,
    data: {
      versions: [
        { appVersion: '1.2.9', versionStatus: 2 },
        { appVersion: '1.10.0', versionStatus: 0, versionId: 'draft' },
      ],
    },
  };
  assert.equal(nextAppVersion(list), '1.10.1');
  assert.equal(findDraftVersionId(list), 'draft');
});

test('repair adds missing scopes, events, callback and publishes auto-approved version', async () => {
  const h = harness();
  const result = await repairWithClient(h.client, 'cli_x', { wait: async () => {} });
  assert.equal(result.ok, true);
  assert.deepEqual(h.state.events, ['im.message.receive_v1']);
  assert.deepEqual(h.state.callbacks, ['card.action.trigger']);
  assert.equal(h.state.eventMode, 4);
  assert.equal(h.state.callbackMode, 4);
  assert.equal(h.state.created.visibleSuggest.isAll, 1);
  assert.equal(h.state.created.blackVisibleSuggest.members[0], 'ou_blocked');
  const scope = h.calls.find((call) => call.pathname.includes('/scope/update/'));
  assert.deepEqual(scope.body.userScopeIDs, []);
  assert.equal(scope.body.appScopeIDs.length, 5);
  assert.ok(scope.body.appScopeIDs.includes('t_im:message.reactions:write_only'));
  assert.ok(!scope.body.appScopeIDs.includes('t_im:message.group_msg'));
  assert.equal(
    h.calls.some((call) => call.pathname.includes('/publish/commit/cli_x/v-new')),
    true
  );
  const approval = h.calls.findIndex((call) => call.pathname.includes('/approval_nodes/get/'));
  const commit = h.calls.findIndex((call) => call.pathname.includes('/publish/commit/'));
  assert.ok(approval >= 0 && approval < commit);
});

test('repair does not submit a revision requiring human approval', async () => {
  const h = harness({ human: true });
  const result = await repairWithClient(h.client, 'cli_x', { wait: async () => {} });
  assert.equal(result.reason, 'human_approval_required');
  assert.equal(
    h.calls.some((call) => call.pathname.includes('/publish/commit/')),
    false
  );
});

test('repair reports review lock without creating a version', async () => {
  const h = harness({ underReview: true });
  const result = await repairWithClient(h.client, 'cli_x', { wait: async () => {} });
  assert.equal(result.reason, 'app_under_review');
  assert.equal(
    h.calls.some((call) => call.pathname.includes('/app_version/create/')),
    false
  );
});

test('commit response alone is insufficient and pending review is visible', async () => {
  const staysDraft = harness({ stayDraft: true });
  const unconfirmed = await repairWithClient(staysDraft.client, 'cli_x', { wait: async () => {} });
  assert.equal(unconfirmed.reason, 'publish_unconfirmed');
  assert.equal(staysDraft.calls.filter((call) => call.pathname.includes('/publish/commit/')).length, 1);
  const pending = harness({ versionStatusAfterCommit: 1 });
  const result = await repairWithClient(pending.client, 'cli_x', { wait: async () => {} });
  assert.equal(result.reason, 'pending_review');
});

test('unparseable visibility fails closed before creating a version', async () => {
  const h = harness({ visibility: { code: 0, data: {} } });
  const result = await repairWithClient(h.client, 'cli_x', { wait: async () => {} });
  assert.equal(result.ok, false);
  assert.equal(
    h.calls.some((call) => call.pathname.includes('/app_version/create/')),
    false
  );
});

test('existing draft is submitted rather than creating another', async () => {
  const h = harness();
  h.state.versions.push({ versionId: 'draft', appVersion: '1.0.1', versionStatus: 0 });
  const result = await repairWithClient(h.client, 'cli_x', { wait: async () => {} });
  assert.equal(result.ok, true);
  assert.equal(result.reusedDraft, true);
  assert.equal(
    h.calls.some((call) => call.pathname.includes('/app_version/create/')),
    false
  );
  assert.equal(
    h.calls.some((call) => call.pathname.includes('/publish/commit/cli_x/draft')),
    true
  );
});

test('web QR session is isolated, persisted privately, and supplies CSRF for console API', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axr-feishu-perm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionPath = path.join(dir, 'web-session.json');
  let polls = 0;
  let qr;
  const requests = [];
  const fetcher = async (url, init) => {
    const href = String(url);
    requests.push({ href, headers: new Headers(init?.headers) });
    if (href.includes('/accounts/qrlogin/init')) {
      return new Response(JSON.stringify({ code: 0, data: { step_info: { token: 'qr-token' } } }), {
        status: 200,
        headers: { 'x-flow-key': 'flow-1', 'set-cookie': 'session=abc; Domain=.feishu.cn; Path=/; Secure' },
      });
    }
    if (href.includes('/accounts/qrlogin/polling')) {
      polls += 1;
      return Response.json({
        code: 0,
        data:
          polls === 1
            ? { next_step: 'continue', step_info: { status: 2 } }
            : {
                next_step: 'enter_app',
                step_info: { status: 2, cross_login_uri: 'https://ask.feishu.cn/cross' },
              },
      });
    }
    if (href === 'https://ask.feishu.cn/') return new Response('<html>home</html>', { status: 200 });
    if (href === 'https://ask.feishu.cn/cross') return new Response('', { status: 200 });
    if (href.includes('/app/cli_x/auth')) {
      return new Response('<script>window.csrfToken = "csrf-1"</script>', { status: 200 });
    }
    if (href.includes('/scope/all/cli_x')) return Response.json({ code: 0, data: {} });
    throw new Error(`unexpected URL ${href}`);
  };
  const client = await getConsoleClient({
    appId: 'cli_x',
    sessionPath,
    fetcher,
    onQrCode: async (info) => {
      if (info.payload) qr = info;
    },
    pollIntervalMs: 0,
    maxWaitMs: 1000,
  });
  assert.match(qr.payload, /qr-token/);
  await client.api('/developers/v1/scope/all/cli_x', {});
  const apiRequest = requests.find((request) => request.href.includes('/scope/all/cli_x'));
  assert.equal(apiRequest.headers.get('x-csrf-token'), 'csrf-1');
  assert.match(apiRequest.headers.get('cookie'), /session=abc/);
  assert.equal(fs.existsSync(sessionPath), true);
  assert.doesNotMatch(fs.readFileSync(sessionPath, 'utf8'), /csrf-1|qr-token/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(sessionPath).mode & 0o777, 0o600);
});

test('group messages require explicit opt-in, complete tenant scopes and known approval', async () => {
  assert.ok(REQUIRED_SCOPES.includes('im:message.group_at_msg:readonly'));
  const missing = harness();
  assert.equal((await repairWithClient(missing.client, 'cli_x', { groupMessages: true })).ok, false);
  assert.equal(missing.calls.length, 1);
  const h = harness({ includeGroup: true });
  assert.ok((await repairWithClient(h.client, 'cli_x', { groupMessages: true })).ok);
  assert.ok(
    h.calls.find((c) => c.pathname.includes('/scope/update/')).body.appScopeIDs.includes('t_im:message.group_msg')
  );
  const unknown = harness({ unreviewable: true });
  assert.equal((await repairWithClient(unknown.client, 'cli_x')).reason, 'approval_unknown');
  assert.ok(!unknown.calls.some((c) => c.pathname.includes('/publish/commit/')));
});

test('compact approval response accepts only a strict boolean, respecting explicit manual gates', () => {
  assert.equal(predictApprovalFlow({ code: 0, data: { canAutoApproval: true } }).autoApproved, true);
  for (const value of [false, 1, 'true', null, undefined])
    assert.equal(predictApprovalFlow({ code: 0, data: { canAutoApproval: value } }).autoApproved, false);
  const manual = flow([{ nodeName: '复核', nodeType: '人工审批' }]);
  manual.data.canAutoApproval = true;
  assert.equal(predictApprovalFlow(manual).autoApproved, false);
});
