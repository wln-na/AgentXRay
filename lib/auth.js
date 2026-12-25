const crypto = require('node:crypto');
const express = require('express');

const COOKIE = '__Host-axr';
const TTL = 8 * 3600 * 1000;
const { promisify } = require('node:util');
const derive = promisify(crypto.scrypt);
const cost = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const token = () => crypto.randomBytes(32).toString('base64url');

function authConfig(env = process.env) {
  if (!['127.0.0.1', 'localhost', '::1'].includes(env.HOST || '127.0.0.1')) {
    throw new Error('AgentXRay requires a loopback HOST. Use a local HTTPS proxy instead.');
  }
  const origin = env.AXR_HTTPS_ORIGIN;
  const password = env.AXR_AUTH_PASSWORD;
  if (!origin && !password) return null;
  if (!origin?.startsWith('https://') || new URL(origin).origin !== origin) {
    throw new Error('Set AXR_HTTPS_ORIGIN to the exact HTTPS origin without a trailing slash');
  }
  if (!password || password.trim().length < 12) throw new Error('AXR_AUTH_PASSWORD requires at least 12 characters');
  const salt = crypto.randomBytes(16);
  return { origin, host: new URL(origin).host, salt, hash: crypto.scryptSync(password, salt, 32, cost) };
}

/** Only a local proxy preserving Host and replacing X-Forwarded-Proto may front this listener. */
function mountAuth(app, config) {
  const sessions = new Map();
  let checking = false;
  let failures = 0;
  let resetAt = 0;
  if (config) app.set('trust proxy', 'loopback');
  app.use((req, res, next) => {
    const host = req.get('host');
    if (!config) {
      if (
        !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host) ||
        req.get('x-forwarded-proto') ||
        req.get('forwarded') ||
        req.get('x-forwarded-for')
      ) {
        return res.sendStatus(403);
      }
      return next();
    }
    res.set('Cache-Control', 'no-store');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'no-referrer');
    const write = !['GET', 'HEAD'].includes(req.method);
    if (
      host !== config.host ||
      !req.secure ||
      req.get('x-forwarded-proto') !== 'https' ||
      ((write || req.get('origin')) && req.get('origin') !== config.origin) ||
      (req.get('sec-fetch-site') === 'cross-site' && write)
    ) {
      return res.status(403).json({ error: '请从配置的 HTTPS 地址访问' });
    }
    return next();
  });

  app.post('/api/auth/login', express.json({ limit: '2kb' }), async (req, res, next) => {
    if (!config) return res.sendStatus(404);
    const now = Date.now();
    if (now >= resetAt) {
      resetAt = now + 60000;
      failures = 0;
    }
    if (checking || failures >= 8) return res.status(429).json({ error: '尝试次数过多，请一分钟后再试' });
    const password = req.body?.password;
    // Bound concurrent memory use and avoid blocking the session event loop.
    let valid = false;
    checking = true;
    try {
      if (typeof password === 'string') {
        const candidate = await derive(password, config.salt, config.hash.length, cost);
        valid = crypto.timingSafeEqual(candidate, config.hash);
      }
    } catch (error) {
      return next(error);
    } finally {
      checking = false;
    }
    if (!valid) {
      failures++;
      return res.status(401).json({ error: '密码不正确' });
    }
    const id = token();
    const csrf = token();
    const streams = new Set();
    const revoke = () => {
      clearTimeout(timer);
      sessions.delete(id);
      for (const stream of streams) stream.end();
    };
    const timer = setTimeout(revoke, TTL).unref();
    if (sessions.size >= 16) sessions.values().next().value.revoke();
    sessions.set(id, { csrf, revoke, streams, expires: now + TTL });
    res.append('Set-Cookie', `${COOKIE}=${id}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${TTL / 1000}`);
    return res.json({ authenticated: true, csrf });
  });

  app.get('/api/auth/me', (req, res) => {
    if (!config) return res.json({ authenticated: true });
    const id = req.headers.cookie?.match(/(?:^|;\s*)__Host-axr=([\w-]+)(?:;|$)/)?.[1];
    const session = sessions.get(id);
    if (!session || session.expires <= Date.now()) return res.status(401).json({ authenticated: false });
    return res.json({ authenticated: true, csrf: session.csrf });
  });

  app.use((req, res, next) => {
    if (!config) return next();
    if (req.path === '/api/auth/me') return next();
    const id = req.headers.cookie?.match(/(?:^|;\s*)__Host-axr=([\w-]+)(?:;|$)/)?.[1];
    const session = sessions.get(id);
    if (session && session.expires <= Date.now()) session.revoke();
    if (!sessions.has(id)) {
      if (req.method === 'GET' && (req.path === '/' || req.path.startsWith('/assets/') || req.path === '/favicon.svg'))
        return next();
      return res.set('X-AXR-Auth', 'expired').status(401).json({ error: '需要登录', code: 'AUTH_REQUIRED' });
    }
    if (!['GET', 'HEAD'].includes(req.method) && req.get('x-csrf-token') !== session.csrf) {
      return res.status(403).json({ error: 'CSRF 校验失败', code: 'CSRF_FAILED' });
    }
    session.streams.add(res);
    res.once('close', () => session.streams.delete(res));
    res.locals.session = session;
    return next();
  });
  app.post('/api/auth/logout', (_req, res) => {
    const session = res.locals.session;
    session?.streams.delete(res);
    session?.revoke();
    res
      .append('Set-Cookie', `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`)
      .json({ authenticated: false });
  });
}

module.exports = { authConfig, mountAuth };
