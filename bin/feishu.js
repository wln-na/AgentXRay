const { store } = require('../lib/feishu');
const { transport } = require('../lib/feishu-channel');
const { repairFeishu, REQUIRED_SCOPES } = require('../lib/feishu-permissions');

async function setup({
  database = store(),
  register = require('@larksuiteoapi/node-sdk').registerApp,
  replies = false,
  onQRCodeReady,
}) {
  const existing = database.credentials();
  if (existing && replies) {
    database.update({ ...existing, replies: true });
    return;
  }
  if (existing && !replies)
    throw new Error('Already configured; use setup --replies to enable the existing app events');
  const result = await register({
    source: 'agentxray',
    ...(existing ? { appId: existing.appId } : { createOnly: true }),
    appPreset: { name: 'AgentXRay', desc: '接收本人关注的本地 Agent 会话通知' },
    addons: {
      preset: false,
      scopes: {
        tenant: replies ? [...REQUIRED_SCOPES] : ['im:message:send_as_bot'],
      },
      ...(replies
        ? { events: { items: { tenant: ['im.message.receive_v1'] } }, callbacks: { items: ['card.action.trigger'] } }
        : {}),
    },
    onQRCodeReady,
  });
  const credentials = {
    appId: result.client_id || existing?.appId,
    appSecret: result.client_secret || existing?.appSecret,
    owner: result.user_info?.open_id || existing?.owner,
    brand: result.user_info?.tenant_brand || existing?.brand || 'feishu',
    replies,
  };
  if (!credentials.appId || !credentials.appSecret || !/^ou_[\w-]+$/.test(credentials.owner))
    throw new Error('Missing credentials');
  database.configure(credentials);
}

async function main([command, flag]) {
  const database = store();
  if (command === 'check' && !flag) {
    const origin = 'http://127.0.0.1:3800';
    const response = await fetch(`${origin}/api/feishu`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'check' }),
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    }).catch(() => null);
    if (!response?.ok) {
      console.error('无法检查运行中的服务，请确认本机 3800 已启动。');
      process.exitCode = 1;
      return;
    }
    const report = await response.json();
    const { checks, runtime, listener, targets = [] } = report;
    for (const i of checks.items) console.log(`[${i.state}] ${i.name} · ${i.detail}`);
    if (runtime) {
      console.log(
        `[runtime] ${runtime.mode} · ${runtime.sleepSafe ? 'sleep-safe' : 'sleep-pauses-work'} · ` +
          `${runtime.detail || ''} · online ${runtime.online ?? 0}/${targets.length}`
      );
    }
    if (listener) console.log(`[listener] ${listener.state}`);
    for (const target of targets) {
      if (target.readiness)
        console.log(`[session] ${target.platform} · ${target.sessionId.slice(-8)} · ${target.readiness.detail}`);
    }
    if (checks.items.some((i) => i.state === 'error' || i.state === 'unknown')) process.exitCode = 1;
    return;
  }
  if (command === 'permissions' && (!flag || flag === '--group-messages')) {
    const credentials = database.credentials();
    if (!credentials) throw new Error('Not configured');
    const result = await repairFeishu({
      appId: credentials.appId,
      groupMessages: flag === '--group-messages',
      brand: credentials.brand || 'feishu',
      onQrCode(info) {
        if (info.scanned) return console.log('已扫码，请在手机确认。');
        console.log('请用飞书 App 扫描网页登录二维码，仅用于登录开发者后台。');
        require('qrcode-terminal').generate(info.payload, { small: true });
      },
      onStatus: (message) => console.log(message),
    });
    console.log(result.message);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'test' && database.credentials()) {
    await transport(database.credentials()).send(
      'AgentXRay · 飞书通知测试成功。未包含会话内容。',
      require('node:crypto').randomUUID()
    );
    console.log('测试消息已发送，请查看飞书私聊。');
    return;
  }
  if (command !== 'setup' || (flag && flag !== '--replies')) throw new Error('Usage');
  if (database.credentials() && flag !== '--replies') {
    console.log('已有只通知配置。若要升级为可回复机器人，请运行 npm run feishu -- setup --replies 并再次扫码授权。');
    return;
  }
  await setup({
    database,
    replies: flag === '--replies',
    onQRCodeReady({ url, expireIn }) {
      console.log(
        `仅限本人使用飞书扫码创建独立机器人，请核对权限。有效期约 ${Math.ceil(expireIn / 60)} 分钟。\n${url}`
      );
      require('qrcode-terminal').generate(url, { small: true });
    },
  });
  console.log('已保存独立配置。重启 AgentXRay 后运行 npm run feishu -- check 或在设置中查看自检。');
}
if (require.main === module)
  main(process.argv.slice(2)).catch(() => {
    console.error(
      '飞书操作失败。用法：npm run feishu -- setup [--replies]、npm run feishu -- test 或 npm run feishu -- permissions'
    );
    process.exitCode = 1;
  });
module.exports = { setup };
