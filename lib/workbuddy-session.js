const net = require('node:net');
const fs = require('node:fs/promises');
const path = require('node:path');
const { HOME } = require('./config');

async function requestWorkbuddy(action, sessionId, prompt) {
  const base = path.join(HOME, '.agentxray', 'workbuddy');
  const file = path.join(base, 'desktop.sock');
  const unavailable = { code: 'session_transport_unavailable' };
  try {
    const dir = await fs.lstat(base);
    const socket = await fs.lstat(file);
    if (
      !dir.isDirectory() ||
      !socket.isSocket() ||
      [dir, socket].some((item) => item.uid !== process.getuid() || item.mode & 0o077)
    )
      return unavailable;
  } catch {
    return unavailable;
  }
  return new Promise((resolve) => {
    let sent = false;
    let data = '';
    const client = net.connect(file, () => {
      sent = action === 'send';
      client.end(JSON.stringify({ action, sessionId, prompt }));
    });
    client.setEncoding('utf8');
    client.setTimeout(action === 'send' ? 15000 : 3000, () => client.destroy());
    client.on('data', (chunk) => {
      data += chunk;
      if (data.length > 2048) client.destroy();
    });
    client.on('error', () => client.destroy());
    client.on('close', () => {
      try {
        const result = JSON.parse(data);
        if (result.ok && sessionId !== result.sessionId) throw Error('Mismatch');
        resolve(result);
      } catch {
        resolve(sent ? { code: 'delivery_unknown' } : unavailable);
      }
    });
  });
}

const workbuddy = {
  available: async (id) => (await requestWorkbuddy(id ? 'check' : 'ping', id)).ok === true,
  send: ({ session_id, prompt }) => requestWorkbuddy('send', session_id, prompt),
};
module.exports = { workbuddy, requestWorkbuddy };
