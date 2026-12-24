#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { chmodSync } from 'node:fs';

execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { stdio: 'inherit' });
chmodSync('.githooks/pre-commit', 0o755);
chmodSync('.githooks/pre-push', 0o755);
console.log('Installed AgentXRay Git hooks at .githooks.');
