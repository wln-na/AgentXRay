#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const PLACEHOLDER_USERS = new Set(['example', 'test', 'fake', 'demo', 'user', 'redacted', 'fixture']);
const SENSITIVE_SESSION_PREFIXES = ['01a1f32c', '01a2a62b', '01a2a6df'];
const SENSITIVE_SHORT_IDS = ['34e6c599', 'a9c1a3ca', '62349109', 'c773cde1', 'a500d09e'];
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
  return /fixture|placeholder|example|fake|redacted|synthetic|test-only|test-only/i.test(line);
}

export function scanText(text, file = '<text>') {
  const findings = [];
  const homeUser = basename(process.env.HOME || '').toLowerCase();
  const forbiddenUsers = new Set(['linda']);
  if (homeUser && !PLACEHOLDER_USERS.has(homeUser)) forbiddenUsers.add(homeUser);

  for (const [index, line] of String(text).split(/\r?\n/).entries()) {
    const lineNumber = index + 1;
    const add = (rule, match = line.trim().slice(0, 180)) => findings.push({ file, line: lineNumber, rule, match });
    const pathMatch = line.match(/\/(?:Users|home)\/([^/\s'"`]+)/i);
    if (pathMatch && forbiddenUsers.has(pathMatch[1].toLowerCase())) add('personal-path', pathMatch[0]);

    for (const prefix of SENSITIVE_SESSION_PREFIXES) {
      if (line.toLowerCase().includes(prefix)) add('known-session-prefix', prefix);
    }
    for (const shortId of SENSITIVE_SHORT_IDS) {
      if (line.toLowerCase().includes(shortId)) add('known-session-short-id', shortId);
    }

    const feishuId = line.match(/\b(?:oc|ou)_[a-z0-9]{16,}\b/i);
    if (feishuId && !isPlaceholderLine(line)) add('feishu-identifier', feishuId[0]);

    for (const { rule, pattern } of SECRET_PATTERNS) {
      if (pattern.test(line) && !isPlaceholderLine(line)) add(rule);
    }

    const credential = line.match(
      /\b(?:password|passwd|secret|api[_-]?key)\s*=\s*['"]?([A-Za-z0-9][A-Za-z0-9_-]{11,})/i
    );
    if (credential && !isPlaceholderLine(line)) add('credential-assignment', credential[0].slice(0, 120));
  }
  return findings;
}

export function scanFiles(files, mode, ref) {
  const findings = [];
  for (const file of files.filter(Boolean)) {
    if (file === 'scripts/privacy-scan.mjs' || file === 'test/privacy-scan.test.js') continue;
    if (/\.(png|jpg|jpeg|gif|ico|mp3|wav|zip|gz|sqlite|db)$/i.test(file)) continue;
    try {
      findings.push(...scanText(contentFor(file, mode, ref), file));
    } catch (error) {
      findings.push({ file, line: 0, rule: 'unreadable-file', match: error.message });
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
      console.error(`- ${item.ref ? `${item.ref}:` : ''}${item.file}:${item.line} [${item.rule}] ${item.match}`);
    }
    if (findings.length > 80) console.error(`- ... ${findings.length - 80} more`);
    process.exitCode = 1;
    return;
  }
  console.log(`Privacy scan passed (${mode}${refs.length ? `, ${refs.length} refs` : ''}).`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
