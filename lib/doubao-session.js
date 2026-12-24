const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { HOME } = require('./config');
const { createCache } = require('./cache');

const executable =
  process.env.AGENTXRAY_DOUBAO_CLI || path.join(HOME, '.local/share/agentxray/tools/doubao/node_modules/.bin/doubao');
const validId = (id) => typeof id === 'string' && /^[1-9][0-9]{15,19}$/.test(id);

function invoke(args, { cwd = HOME, prompt } = {}) {
  return new Promise((resolve, reject) => {
    if (!path.isAbsolute(executable)) return reject(Error('Invalid CLI path'));
    const child = execFile(
      executable,
      args,
      {
        cwd,
        timeout: prompt ? 180000 : 6000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH },
      },
      (err, stdout, stderr) => {
        if (err) return reject(Error('Doubao CLI unavailable'));
        resolve(prompt === undefined && args[0] === 'auth' ? stdout + stderr : stdout);
      }
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(prompt);
  });
}

// Only supplement a lagging desktop transcript with pairs actually read from
// the SAME conversation's export. No prompts or replies are written to disk.
function createDoubaoClient(run = invoke) {
  const exports = createCache({ max: 64, ttl: 30 * 60_000 });
  const verified = createCache({ max: 64, ttl: 15000 });
  let auth;
  async function history(id) {
    if (!validId(id)) throw Error('Invalid conversation');
    const rows = JSON.parse(await run(['--export', id]));
    if (!Array.isArray(rows) || !rows.every((r) => typeof r?.query === 'string')) throw Error('Invalid export');
    return rows;
  }
  async function available(id) {
    try {
      if (!auth || auth.until < Date.now()) {
        auth = {
          until: Date.now() + 15000,
          ready: run(['auth', 'status'])
            .then((s) => /已登录|logged in/i.test(s) && !/未登录|not logged in/i.test(s))
            .catch(() => false),
        };
      }
      if (!(await auth.ready)) return false;
      if (!id) return true;
      if (!verified.has(id))
        verified.set(
          id,
          history(id)
            .then((rows) => rows.length > 0)
            .catch(() => false)
        );
      return await verified.get(id);
    } catch {
      return false;
    }
  }
  async function send({ session_id: id, prompt, cwd, baseline }) {
    if (!validId(id)) return { code: 'invalid_transport_payload' };
    verified.delete(id);
    let before;
    try {
      before = await history(id);
      if (!before.length) return { code: 'session_not_found' };
      // Sessions with no project path get an empty private workspace, never
      // the server's cwd or the client's internal log directory.
      if (!cwd) {
        cwd = path.join(HOME, '.agentxray', 'doubao-workspaces', id);
        await fs.mkdir(cwd, { recursive: true, mode: 0o700 });
        if ((await fs.realpath(cwd)) !== cwd) return { code: 'session_cwd_unavailable' };
      }
    } catch {
      return { code: 'session_transport_unavailable' };
    }
    try {
      await run(['--resume', id, '-p', '-', '--output-format', 'json', '--permission-mode', 'ask_always'], {
        cwd,
        prompt,
      });
      const after = await history(id);
      const turn = after[before.length];
      if (
        after.length !== before.length + 1 ||
        !before.every((row, i) => row.query === after[i].query && row.response === after[i].response) ||
        turn?.query.trim() !== prompt.trim() ||
        typeof turn.response !== 'string' ||
        !turn.response.trim()
      )
        return { code: 'delivery_unknown' };
      const recent = exports.get(id) || [];
      exports.set(id, [
        ...recent.slice(-9),
        { baseline, query: turn.query, response: turn.response, at: new Date().toISOString() },
      ]);
      return { ok: true };
    } catch {
      return { code: 'delivery_unknown' };
    }
  }
  return { available, send, latest: (id) => exports.get(id) };
}
module.exports = { createDoubaoClient, doubao: createDoubaoClient(), validId };
