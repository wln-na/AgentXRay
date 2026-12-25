const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const CLI = path.join(__dirname, '..', 'bin', 'agentxray.js');

function runCli(...args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

describe('agentxray CLI arguments', () => {
  it('rejects invalid or missing port values', () => {
    for (const args of [['--port'], ['--port', 'abc'], ['--port', '0'], ['--port=65536'], ['-p', '-1']]) {
      const result = runCli(...args);
      assert.equal(result.status, 1, `expected failure for ${args.join(' ')}`);
      assert.match(result.stderr, /--port requires a numeric port \(1-65535\)/);
    }
  });

  it('rejects a missing host value', () => {
    const result = runCli('--host');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--host requires a value/);
  });
});
