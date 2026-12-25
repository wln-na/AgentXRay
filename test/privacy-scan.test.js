const test = require('node:test');
const assert = require('node:assert/strict');

test('privacy scanner accepts synthetic paths and fixture credentials', async () => {
  const { scanText } = await import('../scripts/privacy-scan.mjs');
  assert.deepEqual(scanText('/Users/example/project password=fixture-secret'), []);
});

test('privacy scanner rejects a private path and session ID without echoing either', async () => {
  const { scanText } = await import('../scripts/privacy-scan.mjs');
  const path = ['/Users', 'private-person', 'docs'].join('/');
  const id = ['12345678', '1234', '4567', '89ab', '0123456789ab'].join('-');
  const findings = scanText(['/Users/example/project', path, id].join(' '));
  assert.deepEqual(
    findings.map((finding) => finding.rule),
    ['personal-path', 'session-identifier']
  );
  assert.ok(!JSON.stringify(findings).includes(id));
  assert.ok(!JSON.stringify(findings).includes(path));
});

test('privacy scanner rejects non-fixture credential assignments', async () => {
  const { scanText } = await import('../scripts/privacy-scan.mjs');
  assert.equal(scanText(['api_key', 'production-secret-value'].join('='))[0].rule, 'credential-assignment');
});
