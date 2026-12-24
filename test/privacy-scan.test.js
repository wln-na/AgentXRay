const test = require('node:test');
const assert = require('node:assert/strict');

test('privacy scanner accepts synthetic paths and fixture credentials', async () => {
  const { scanText } = await import('../scripts/privacy-scan.mjs');
  assert.deepEqual(scanText('/Users/example/project password=fixture-secret'), []);
});

test('privacy scanner rejects personal paths and known session prefixes', async () => {
  const { scanText } = await import('../scripts/privacy-scan.mjs');
  const findings = scanText('/Users/linda/private 01a1f32c-04b9-76f3-bf79-78fe7c2d7ab5');
  assert.deepEqual(
    findings.map((finding) => finding.rule),
    ['personal-path', 'known-session-prefix']
  );
});

test('privacy scanner rejects non-fixture credential assignments', async () => {
  const { scanText } = await import('../scripts/privacy-scan.mjs');
  assert.equal(scanText('api_key=production-secret-value')[0].rule, 'credential-assignment');
});
