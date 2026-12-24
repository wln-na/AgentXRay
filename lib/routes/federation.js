const { createConnections } = require('../federation/connections');
const { createCoordinator } = require('../federation/coordinator');
const { createSnapshots } = require('../federation/snapshots');
const { nodeCapabilities, queryNode, scopeQuery, nodeDetail, nodeWatch } = require('../federation/node');

// Tunnels terminate at loopback. Restrict this API even when the rest of the
// application was explicitly bound to a network interface. Reject browser
// cross-origin access and DNS rebinding before reading config or opening SSH.
function localOnly(req, res, next) {
  const peer = req.socket.remoteAddress;
  const loopback = (name) => ['127.0.0.1', 'localhost', '[::1]'].includes(name);
  try {
    const host = new URL(`${req.protocol}://${req.headers.host}`);
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer) || !loopback(host.hostname)) throw new Error();
    if (req.headers.origin) {
      const origin = new URL(req.headers.origin);
      if (!loopback(origin.hostname) || origin.origin !== host.origin) throw new Error();
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') throw new Error();
  } catch {
    return res.status(403).json({ error: 'Federation requires a same-origin loopback connection' });
  }
  res.setHeader('Cache-Control', 'no-store');
  next();
}
function mountFederationRoutes(app, { connections = createConnections(), coordinatorOptions } = {}) {
  const coordinator = createCoordinator(connections, coordinatorOptions);
  const snapshots = createSnapshots();
  const active = new Map();
  let closed = false;
  const route = (handler) => async (req, res) => {
    const controller = new AbortController();
    req.federationSignal = controller.signal;
    active.set(res, controller);
    const cleanup = () => {
      controller.abort();
      active.delete(res);
    };
    res.once('close', cleanup);
    res.once('finish', cleanup);
    try {
      await handler(req, res);
    } catch (error) {
      if (res.headersSent) return res.end();
      if (!res.destroyed) res.status(error.status || error.statusCode || 500).json({ error: error.message });
    }
  };
  const prefix = '/api/federation';
  app.use(prefix, localOnly, (_req, res, next) => {
    if (closed) return res.status(503).json({ error: 'Federation is closed' });
    next();
  });
  app.get(`${prefix}/node/capabilities`, (_req, res) => res.json(nodeCapabilities()));
  for (const kind of ['sessions', 'search']) {
    app.get(
      `${prefix}/node/${kind}`,
      route(async (req, res) => {
        const scope = scopeQuery(req.query);
        res.json(
          await snapshots.page({
            cursor: req.query.cursor,
            limit: req.query.limit,
            scope: JSON.stringify([kind, scope]),
            load: () => queryNode(scope, kind, { signal: req.federationSignal }),
          })
        );
      })
    );
    app.get(
      `${prefix}/${kind}`,
      route(async (req, res) => res.json(await coordinator.page(req.query, kind, { signal: req.federationSignal })))
    );
  }
  app.get(
    `${prefix}/node/session`,
    route(async (req, res) => res.json(await nodeDetail(req.query, { signal: req.federationSignal })))
  );
  app.get(`${prefix}/node/watch`, route(nodeWatch));
  app.get(
    `${prefix}/session`,
    route(async (req, res) => res.json(await coordinator.detail(req.query, { signal: req.federationSignal })))
  );
  app.get(
    `${prefix}/watch`,
    route((req, res) => coordinator.watch(req, res))
  );
  app.get(
    `${prefix}/sources`,
    route(async (_req, res) => res.json({ sources: await coordinator.sources() }))
  );
  app.post(
    `${prefix}/sources`,
    route(async (req, res) => {
      const source = await connections.create(req.body);
      coordinator.clear();
      res.status(201).json({ source });
    })
  );
  app.patch(
    `${prefix}/sources/:id`,
    route(async (req, res) => {
      const source = await connections.update(req.params.id, req.body);
      coordinator.clear();
      res.json({ source });
    })
  );
  app.delete(
    `${prefix}/sources/:id`,
    route(async (req, res) => {
      await connections.remove(req.params.id);
      coordinator.clear();
      res.json({ ok: true });
    })
  );
  app.post(
    `${prefix}/sources/:id/connect`,
    route(async (req, res) => {
      const source = await connections.connect(req.params.id);
      coordinator.clear();
      res.json({ source });
    })
  );
  app.use(prefix, (_req, res) => res.status(404).json({ error: 'Unknown federation operation' }));
  return {
    close: () => {
      closed = true;
      for (const [res, controller] of active) {
        controller.abort();
        res.end();
      }
      active.clear();
      coordinator.clear();
      snapshots.clear();
      return connections.close();
    },
  };
}
module.exports = mountFederationRoutes;
module.exports.localOnly = localOnly;
