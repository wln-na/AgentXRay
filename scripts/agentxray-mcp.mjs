#!/usr/bin/env node
import crypto from 'node:crypto';
import readline from 'node:readline';

const BASE_URL = process.env.AGENTXRAY_URL || 'http://127.0.0.1:3800';
const TOOL_NAMES = {
  status: 'agentxray_feishu_status',
  sessions: 'agentxray_list_sessions',
  send: 'agentxray_send_session_message',
  bind: 'agentxray_bind_feishu_session',
};

const tools = [
  {
    name: TOOL_NAMES.status,
    description: '读取 AgentXRay 飞书连接、绑定会话、队列和平台自检状态。只读，不启动 Agent。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: TOOL_NAMES.sessions,
    description: '列出 AgentXRay 可见的本机会话，返回平台、完整 session ID、标题和最近活动时间。',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', description: '可选平台，例如 codex、claude-code、workbuddy、doubao' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.send,
    description:
      '向 AgentXRay 支持原生发送的会话提交一条消息。发送前会校验完整平台和 session ID，并返回 accepted、busy 或 delivery_unknown。不能绕过平台登录或宿主权限，也不会创建新会话。',
    inputSchema: {
      type: 'object',
      required: ['platform', 'sessionId', 'prompt'],
      properties: {
        platform: { type: 'string' },
        sessionId: { type: 'string' },
        prompt: { type: 'string', minLength: 1, maxLength: 100000 },
        requestId: { type: 'string', maxLength: 256 },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.bind,
    description:
      '让 AgentXRay 关注一个已有会话并同步到飞书。默认仅通知。设置 reply=true 前必须先通过 AgentXRay 自检确认原生续聊通道可用。',
    inputSchema: {
      type: 'object',
      required: ['platform', 'sessionId'],
      properties: {
        platform: { type: 'string' },
        sessionId: { type: 'string' },
        reply: { type: 'boolean', default: false },
        groupType: { type: 'string', enum: ['group', 'topic'], default: 'group' },
      },
      additionalProperties: false,
    },
  },
];

function result(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}
function errorResult(message, details = undefined) {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message, details }, null, 2) }],
  };
}
async function request(path, options = {}) {
  const response = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 2000) };
  }
  if (!response.ok) {
    const error = new Error(body?.message || body?.error || `AgentXRay HTTP ${response.status}`);
    error.status = response.status;
    error.body = body;
    throw error;
  }
  return body;
}
async function callTool(name, args = {}) {
  if (name === TOOL_NAMES.status) return result(await request('/api/feishu'));
  if (name === TOOL_NAMES.sessions) {
    const limit = Math.min(50, Math.max(1, Number(args.limit || 20)));
    const platforms = args.platform ? [args.platform] : ['codex', 'claude-code', 'dsh', 'workbuddy', 'doubao'];
    const rows = [];
    for (const platform of platforms) {
      const body = await request(`/api/${encodeURIComponent(platform)}/sessions?limit=${limit}`);
      for (const session of body.sessions || []) {
        rows.push({
          platform,
          sessionId: session.id,
          title: session.title || session.bestTitle || session.firstUserMessage || null,
          lastActivity: session.lastActivity || session.timestamp || null,
          status: session.status || session.lifecycle || null,
        });
      }
    }
    rows.sort((a, b) => String(b.lastActivity || '').localeCompare(String(a.lastActivity || '')));
    return result({ ok: true, sessions: rows.slice(0, limit) });
  }
  if (name === TOOL_NAMES.send) {
    if (typeof args.platform !== 'string' || typeof args.sessionId !== 'string' || typeof args.prompt !== 'string')
      throw new Error('platform、sessionId、prompt 都是必填项');
    const requestId = args.requestId || `mcp-${crypto.randomUUID()}`;
    const body = await request(`/api/sessions/${encodeURIComponent(args.sessionId)}/compose`, {
      method: 'POST',
      body: JSON.stringify({
        platform: args.platform,
        prompt: args.prompt,
        request_id: requestId,
      }),
    });
    return result(body);
  }
  if (name === TOOL_NAMES.bind) {
    if (typeof args.platform !== 'string' || typeof args.sessionId !== 'string')
      throw new Error('platform 和 sessionId 都是必填项');
    const body = await request('/api/feishu', {
      method: 'POST',
      headers: { origin: new URL(BASE_URL).origin },
      body: JSON.stringify({
        platform: args.platform,
        sessionId: args.sessionId,
        mode: args.reply === true ? 'reply' : 'notify',
        groupType: args.groupType === 'topic' ? 'topic' : 'group',
      }),
    });
    return result(body);
  }
  throw new Error(`未知工具：${name}`);
}
async function handle(message) {
  if (message.method === 'initialize') {
    return {
      protocolVersion: message.params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'agentxray-workbuddy', version: '1.0.0' },
      instructions:
        'AgentXRay MCP connector. WorkBuddy can query AgentXRay and send to supported existing sessions. It does not create sessions or bypass native host authentication.',
    };
  }
  if (message.method === 'notifications/initialized' || message.method === 'notifications/cancelled') return null;
  if (message.method === 'ping') return {};
  if (message.method === 'tools/list') return { tools };
  if (message.method === 'tools/call') {
    try {
      return await callTool(message.params?.name, message.params?.arguments || {});
    } catch (error) {
      return errorResult(
        error.message,
        error.body || error.status ? { status: error.status, body: error.body } : undefined
      );
    }
  }
  throw new Error(`Unsupported MCP method: ${message.method}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
    const value = await handle(message);
    if (message.id !== undefined && value !== null)
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: value })}\n`);
  } catch (error) {
    if (message?.id !== undefined)
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: error.message } })}\n`
      );
  }
});
