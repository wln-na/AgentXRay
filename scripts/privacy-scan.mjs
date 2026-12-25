#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const PLACEHOLDER_USERS = new Set([
  'example',
  'test',
  'fake',
  'demo',
  'user',
  'redacted',
  'fixture',
  'alice',
  'bob',
  'tester',
  'me',
  'u',
]);
// Match previously reported short handles without copying them into the rule source.
const knownHandles = new Set([
  '54f564874b6d4910ad6fa4dd0161c0d94db58fc48cff7df50cb9a47a3aa36aa3',
  '6b1044da470c635c5fd79f7e37d2cb165bcfd25febf79b3d517b90bdd5c155ee',
  '50341aded29ac7af53ad55d211d74e60e10dac749e5aca1aaa50c8dcdc162c64',
  '0161b19c0306df87b17857c283d519cac2bf227995cb868d4dc7859f64cf3a1d',
  '05701ba0d573bfaa3ca875bc6eb61dedb09e308130d469f7275c81cb279ab982',
  'd9184e2be0e7a32e19b74d2b8dcd1a36f7bda11af2d71be51f02a082045b2de1',
  '53ea62033442ed5149c5dcd19b3439004e85f0fdf9818fc98688086db92372ba',
  '3cf720d565b06d4e0caf0b68bad990371ae7a1a6e87af6f2875e492150084947',
]);
const uuidPattern = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;
const SECRET_PATTERNS = [
  { rule: 'private-key', pattern: /-----BEGIN [A-Z ]+PRIVATE KEY-----/i },
  {
    rule: 'access-token',
    pattern: /\b(?:AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/,
  },
  { rule: 'bearer-token', pattern: /Authorization\s*[:=]\s*Bearer\s+[A-Za-z0-9._-]{20,}/i },
];

function command(name, args) {
  return execFileSync('git', [name, ...args], { encoding: 'utf8' });
}

function trackedFiles(mode, ref) {
  if (mode === 'staged') return command('diff', ['--cached', '--name-only', '-z', '--diff-filter=ACMR']).split('\0');
  if (mode === 'ref') return command('ls-tree', ['-r', '--name-only', '-z', ref]).split('\0');
  return command('ls-files', ['-z']).split('\0');
}

function contentFor(file, mode, ref) {
  if (mode === 'staged') return command('show', [`:${file}`]);
  if (mode === 'ref') return command('show', [`${ref}:${file}`]);
  return readFileSync(file, 'utf8');
}

function isPlaceholderLine(line) {
  return /fixture|placeholder|example|fake|redacted|synthetic|test-only/i.test(line);
}

export function scanText(text, file = '<text>') {
  const findings = [];
  for (const [index, line] of String(text).split(/\r?\n/).entries()) {
    const lineNumber = index + 1;
    const add = (rule) => findings.push({ file, line: lineNumber, rule });
    const normalized = line.replaceAll('\\/', '/');
    for (const [, name] of normalized.matchAll(/(?:^|file:\/\/|[^a-z0-9_./-])\/(?:Users|home)\/([\w.-]+)/gi)) {
      if (!PLACEHOLDER_USERS.has(name.toLowerCase())) add('personal-path');
    }
    for (const [id] of line.matchAll(uuidPattern)) {
      // Test fixtures use repeated digits or explicit counter suffixes.
      if (!/(.)\1{3}/.test(id)) add('session-identifier');
    }
    for (const [id] of line.matchAll(/(?<![0-9a-f])[0-9a-f]{8}(?![0-9a-f])/gi)) {
      if (knownHandles.has(createHash('sha256').update(id.toLowerCase()).digest('hex'))) add('known-session-id');
    }

    const feishuId = line.match(/\b(?:oc|ou)_[a-z0-9]{16,}\b/i);
    if (feishuId && !isPlaceholderLine(line)) add('feishu-identifier');

    for (const { rule, pattern } of SECRET_PATTERNS) {
      if (pattern.test(line) && !isPlaceholderLine(line)) add(rule);
    }

    const credential = line.match(
      /\b(?:password|passwd|secret|api[_-]?key)\s*=\s*['"]?([A-Za-z0-9][A-Za-z0-9_-]{11,})/i
    );
    if (credential && !isPlaceholderLine(line)) add('credential-assignment');
  }
  return findings;
}

export function scanFiles(files, mode, ref) {
  const findings = [];
  for (const file of files.filter(Boolean)) {
    if (/\.(png|jpg|jpeg|gif|ico|mp3|wav|zip|gz|sqlite|db)$/i.test(file)) continue;
    try {
      findings.push(...scanText(contentFor(file, mode, ref), file));
    } catch {
      findings.push({ file, line: 0, rule: 'unreadable-file' });
    }
  }
  return findings;
}

function publicRefs() {
  return command('for-each-ref', ['--format=%(refname)', 'refs/remotes/origin', 'refs/heads'])
    .split(/\r?\n/)
    .filter((ref) => ref && !ref.endsWith('/HEAD'));
}

function main() {
  const args = new Set(process.argv.slice(2));
  let mode = args.has('--staged') ? 'staged' : 'worktree';
  let refs = [];
  if (args.has('--all-public-refs')) {
    mode = 'ref';
    refs = publicRefs();
  }
  const findings = [];
  if (mode === 'ref') {
    for (const ref of refs)
      findings.push(...scanFiles(trackedFiles('ref', ref), 'ref', ref).map((item) => ({ ...item, ref })));
  } else {
    findings.push(...scanFiles(trackedFiles(mode), mode));
  }

  if (findings.length) {
    console.error(`Privacy scan failed with ${findings.length} finding(s).`);
    for (const item of findings.slice(0, 80)) {
      console.error(`- ${item.ref ? `${item.ref}:` : ''}${item.file}:${item.line} [${item.rule}]`);
    }
    if (findings.length > 80) console.error(`- ... ${findings.length - 80} more`);
    process.exitCode = 1;
    return;
  }
  console.log(`Privacy scan passed (${mode}${refs.length ? `, ${refs.length} refs` : ''}).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
