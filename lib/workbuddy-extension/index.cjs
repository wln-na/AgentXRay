// WorkBuddy service entry. A private per-user directory protects both ends
// of this socket. No web listener, token, shell or session creation method.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const base = path.join(os.homedir(), '.agentxray', 'workbuddy');
const socket = path.join(base, 'desktop.sock');
let server;
async function handle(wb, request) {
  const { action, sessionId, prompt } = request;
  const api = wb.conversations;
  if (!api?.get || !api.sendPrompt) return { code: 'session_transport_unavailable' };
  if (action === 'ping') return { ok: true };
  if (
    !['check', 'send'].includes(action) ||
    typeof sessionId !== 'string' ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sessionId)
  )
    return { code: 'invalid_transport_payload' };
  let result;
  try {
    result = await api.get(sessionId);
  } catch (error) {
    return { code: 'session_transport_unavailable', denied: error.code === 'PERMISSION_DENIED' };
  }
  const info = result?.info || result;
  if (info?.id !== sessionId || info.parentId || info.archived || info.deleted) return { code: 'session_not_found' };
  if (action === 'check') return { ok: true, sessionId };
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 100000 || prompt.includes('\0'))
    return { code: 'invalid_transport_payload' };
  if (['running', 'busy', 'waiting', 'pending', 'executing'].includes(info.status) || info.isRunning)
    return { code: 'session_busy' };
  const response = await api.sendPrompt(sessionId, [{ type: 'text', text: prompt }], {});
  if (
    response?.errorCode ||
    response?.success === false ||
    (response?.conversationId && response.conversationId !== sessionId)
  )
    return { code: 'delivery_unknown' };
  return { ok: true, sessionId };
}

async function activate(wb) {
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(base);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077) throw Error('Unsafe directory');
  if (fs.existsSync(socket)) {
    if (!fs.lstatSync(socket).isSocket()) throw Error('Invalid socket');
    const active = await new Promise((resolve) => {
      const probe = net.connect(socket, () => {
        probe.destroy();
        resolve(true);
      });
      probe.on('error', (error) => resolve(error.code !== 'ECONNREFUSED'));
    });
    if (active) throw Error('Already listening');
    fs.unlinkSync(socket);
  }
  server = net.createServer({ allowHalfOpen: true }, (connection) => {
    connection.setTimeout(15000, () => connection.destroy());
    connection.on('error', () => connection.destroy());
    let body = '';
    connection.setEncoding('utf8');
    connection.on('data', (part) => {
      body += part;
      if (body.length > 610000) connection.destroy();
    });
    connection.on('end', async () => {
      if (!body || connection.destroyed) return connection.destroy();
      try {
        connection.end(JSON.stringify(await handle(wb, JSON.parse(body))));
      } catch {
        connection.end(JSON.stringify({ code: 'delivery_unknown' }));
      }
    });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(socket, resolve));
  fs.chmodSync(socket, 0o600);
}
function deactivate() {
  server?.close();
}
module.exports = { activate, deactivate, handle };
