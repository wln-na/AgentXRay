const { randomUUID } = require('node:crypto');
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

// --- Unified filesystem utilities ---
// Safe directory traversal, streaming JSONL parsing, and atomic writes.

const READ_ROOTS = [path.resolve(process.env.HOME || '/root'), path.resolve(os.tmpdir())];
const REAL_READ_ROOTS = READ_ROOTS.map((root) => {
  try {
    return fs.realpathSync(root);
  } catch {
    return root;
  }
});

function safeAbsolutePath(filePath) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || filePath.includes('\0')) {
    throw new TypeError('Expected an absolute file path');
  }
  const resolved = fs.realpathSync(path.resolve(filePath));
  for (const root of REAL_READ_ROOTS) {
    const relative = path.relative(root, resolved);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
    return relative === '' ? root : path.join(root, relative);
  }
  throw new TypeError('Path escapes the configured read roots');
}
// Extracted from repeated patterns across platforms/codex.js, claude-desktop.js,
// backup.js, prompts.js, and insights.js.

/**
 * Safely and recursively walk a directory, invoking visitor for every file.
 *
 * - Symlinked directories are skipped (never followed) to prevent escapes and loops.
 * - Unreadable directories are silently skipped (no throw), matching the
 *   best-effort bulk-scan semantics used by backup/insights.
 * - visitor receives (filePath, dirent) for every regular file.
 *
 * @param {string} root - absolute directory to walk
 * @param {(filePath: string, dirent: import('fs').Dirent) => void|Promise<void>} visitor
 */
async function safeWalk(root, visitor) {
  let entries;
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return; // unreadable directory — skip silently
  }
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);
    if (entry.isSymbolicLink()) continue; // never follow symlinks
    if (entry.isDirectory()) {
      await safeWalk(fullPath, visitor);
    } else if (entry.isFile()) {
      await visitor(fullPath, entry);
    }
  }
}

/**
 * Stream a JSONL file line by line, invoking onLine for each successfully
 * parsed record. Malformed lines are passed to onError (or skipped by default).
 *
 * Returns a Promise that resolves when the stream ends.
 *
 * @param {string} filePath
 * @param {(record: unknown, line: string) => void|Promise<void>} onLine
 * @param {(line: string, error: Error) => void} [onError]
 */
function readJsonlLines(filePath, onLine, onError) {
  const safePath = safeAbsolutePath(filePath);
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(safePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    rl.on('line', (line) => {
      if (!line.trim()) return;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch (err) {
        if (onError) onError(line, err);
        return;
      }
      onLine(rec, line);
    });
    rl.on('close', () => {
      stream.destroy();
      resolve();
    });
    stream.on('error', (err) => {
      rl.close();
      reject(err);
    });
  });
}

/**
 * Async-generator over a JSONL file: yields each successfully parsed record.
 * Blank lines are skipped; malformed lines are skipped silently. Closing the
 * stream is handled in the generator's finally block, so both normal
 * completion and early return (breaking out of the for-await loop) clean up.
 *
 * This is the same boilerplate every adapter hand-rolled as
 *   const stream = fs.createReadStream(...); const rl = readline.createInterface(...);
 *   for await (const line of rl) { if (!line.trim()) continue; try { rec = JSON.parse(line) } catch { continue } ... }
 * but with the stream lifecycle centralized.
 *
 * @param {string} filePath
 * @param {{ lineFilter?: (line: string) => boolean }} [options]
 * @returns {AsyncGenerator<object>}
 */
async function* iterateJsonlLines(filePath, { lineFilter } = {}) {
  const safePath = safeAbsolutePath(filePath);
  const stream = fs.createReadStream(safePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      // Optional cheap pre-parse skip (e.g. substring pre-filters in the
      // search and spawn scanners) so hot scans avoid JSON.parse on noise.
      if (lineFilter && !lineFilter(line)) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      yield rec;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

/**
 * Async-generator over a text file's lines (unparsed). Same stream lifecycle
 * as iterateJsonlLines; used by line-level scanners (e.g. the insights
 * scanner, which must JSON-parse each line itself across many log shapes).
 *
 * @param {string} filePath
 * @returns {AsyncGenerator<string>}
 */
async function* iterateTextLines(filePath) {
  const safePath = safeAbsolutePath(filePath);
  const stream = fs.createReadStream(safePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) yield line;
  } finally {
    rl.close();
    stream.destroy();
  }
}

// Identify the trusted root before creating any directories. Resolve each
// component separately so a symlink cannot redirect a missing subtree.
async function stateDirectory(dir, create = false) {
  if (!path.isAbsolute(dir) || dir.split(path.sep).includes('..')) {
    throw new TypeError('Invalid state path');
  }
  for (const [index, root] of READ_ROOTS.entries()) {
    const relative = path.relative(root, dir);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
    let current = REAL_READ_ROOTS[index];
    for (const part of relative.split(path.sep).filter(Boolean)) {
      const child = path.join(current, path.basename(part));
      if (create) {
        try {
          await fsp.mkdir(child, { mode: 0o700 });
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
      if (!(await fsp.lstat(child)).isDirectory()) {
        throw Object.assign(new TypeError('Invalid state directory'), { code: 'ENOTDIR' });
      }
      current = child;
    }
    return current;
  }
  throw new TypeError('State path outside configured roots');
}

/**
 * Atomically write content to a file via tmp-file + rename so a crash
 * mid-write never truncates the destination. Parent directories are created
 * automatically.
 *
 * @param {string} filePath
 * @param {string} content
 * @param {BufferEncoding} [encoding='utf8']
 */
async function atomicWrite(filePath, content, encoding = 'utf8') {
  if (!path.isAbsolute(filePath) || filePath.split(path.sep).includes('..')) throw new TypeError('Invalid state path');
  const dir = await stateDirectory(path.dirname(filePath), true);
  return replaceInDirectory(dir, path.basename(filePath), content, encoding);
}

// The caller checks the directory. Replace the entry instead of writing through a link.
async function replaceInDirectory(dir, filename, content, encoding = 'utf8') {
  const name = path.basename(filename);
  if (!name || name === '.' || name === '..') throw new TypeError('Invalid state filename');
  const destination = path.join(dir, name);
  const tmpPath = path.join(dir, `${randomUUID()}.tmp`);
  const handle = await fsp.open(tmpPath, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(content, { encoding });
    } finally {
      await handle.close();
    }
    await fsp.rename(tmpPath, destination);
  } finally {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
  }
}

// Check the open handle against the directory entry before reading any bytes.
async function readRegularText(filePath) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const missing = () => Object.assign(new Error('Expected a regular file'), { code: 'ENOENT' });
  const entry = await fsp.lstat(filePath);
  if (!entry.isFile() || entry.nlink !== 1) throw missing();
  const handle = await fsp.open(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || entry.dev !== stat.dev || entry.ino !== stat.ino) throw missing();
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

module.exports = {
  stateDirectory,
  readRegularText,
  replaceInDirectory,
  safeWalk,
  readJsonlLines,
  iterateJsonlLines,
  iterateTextLines,
  atomicWrite,
};
