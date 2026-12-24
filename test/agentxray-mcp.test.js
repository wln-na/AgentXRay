const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const script = path.join(__dirname, '..', 'scripts', 'agentxray-mcp.mjs');

function callMcp(messages, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    let error = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const lines = output.trim().split('\n').filter(Boolean);
      if (lines.length >= messages.length) child.kill();
    });
    child.stderr.on('data', (chunk) => {
      error += chunk;
    });
    child.on('error', reject);
    child.on('close', () => {
      if (error) reject(new Error(error));
      else
        resolve(
          output
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        );
    });
    for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
  });
}

test('AgentXRay MCP server exposes the WorkBuddy connector tools', async () => {
  const responses = await callMcp([
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ]);
  assert.equal(responses[0].result.serverInfo.name, 'agentxray-workbuddy');
  const names = responses[1].result.tools.map((tool) => tool.name);
  assert.deepEqual(names, [
    'agentxray_feishu_status',
    'agentxray_list_sessions',
    'agentxray_send_session_message',
    'agentxray_bind_feishu_session',
  ]);
});

test('WorkBuddy installation preserves desktop connectors and leaves CodeBuddy CLI untouched', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'axr-mcp-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const desktop = path.join(home, '.workbuddy', 'mcp.json');
  const cli = path.join(home, '.codebuddy', '.mcp.json');
  for (const file of [desktop, cli]) fs.mkdirSync(path.dirname(file));
  const initial = { mcpServers: { other: { command: 'fixture' } }, disabledMcpServers: ['other'] };
  fs.writeFileSync(desktop, JSON.stringify(initial));
  fs.writeFileSync(cli, 'unchanged');
  const install = () =>
    execFileSync(process.execPath, [path.join(path.dirname(script), 'install-workbuddy-mcp.js')], {
      env: { ...process.env, HOME: home },
      stdio: 'pipe',
    });
  install();
  install();
  const config = JSON.parse(fs.readFileSync(desktop));
  assert.deepEqual(config.mcpServers.agentxray, { command: process.execPath, args: [script], type: 'stdio' });
  delete config.mcpServers.agentxray;
  assert.deepEqual(config, initial);
  assert.equal(fs.readFileSync(cli, 'utf8'), 'unchanged');
  for (const invalid of ['{', '{"mcpServers":[]}', '{"mcpServers":{"agentxray":{"command":"other"}}}']) {
    fs.writeFileSync(desktop, invalid);
    assert.throws(install);
    assert.equal(fs.readFileSync(desktop, 'utf8'), invalid);
  }
});

test('MCP bind reaches the same-origin Feishu route in notify mode by default', async (t) => {
  const express = require('express');
  const app = express();
  app.use(express.json());
  const calls = [];
  require('../lib/routes/feishu')(app, () => ({
    follow(input) {
      calls.push(input);
      return { configured: true, targets: [] };
    },
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const args = { platform: 'workbuddy', sessionId: 'test-session' };
  const [response] = await callMcp(
    [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'agentxray_bind_feishu_session', arguments: args },
      },
    ],
    { ...process.env, AGENTXRAY_URL: `http://127.0.0.1:${server.address().port}` }
  );
  assert.deepEqual(calls, [{ ...args, mode: 'notify', groupType: 'group' }]);
  assert.equal(JSON.parse(response.result.content[0].text).configured, true);
});
