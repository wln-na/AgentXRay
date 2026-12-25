const { validateResponse } = require('../contracts');
function status(res, value) {
  validateResponse('feishu.status', value);
  return res.set('Cache-Control', 'no-store').json(value);
}
module.exports = function mountFeishuRoutes(app, getBridge) {
  app.get('/api/feishu', (_req, res) => {
    status(res, getBridge()?.status() || { configured: false, targets: [] });
  });
  app.post('/api/feishu', async (req, res) => {
    const host = req.get('host');
    if (
      !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host) ||
      req.get('origin') !== `http://${host}` ||
      !req.is('application/json') ||
      req.get('sec-fetch-site') === 'cross-site'
    )
      return res.sendStatus(403);
    const bridge = getBridge();
    if (req.body?.action === 'check') {
      try {
        return status(
          res,
          bridge
            ? await bridge.check()
            : { configured: false, targets: [], checks: await require('../feishu-check').checkFeishu({}) }
        );
      } catch {
        return res.status(503).json({ error: '未能完成自检，请稍后重试。' });
      }
    }
    if (!bridge) return res.status(409).json({ error: '请先在本机配置飞书并重启服务' });
    if (req.body?.action === 'keepAwake') {
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return res.sendStatus(403);
      if (![0, 30, 60, 120, 240].includes(req.body.minutes))
        return res.status(400).json({ error: '请选择有效的保活时长。' });
      try {
        return status(res, await bridge.keepAwake(req.body.minutes));
      } catch {
        return res.status(409).json({ error: '未能更改保活状态。请刷新并检查本机环境和绑定。' });
      }
    }
    if (req.body?.action === 'repairGroup') {
      try {
        return status(res, await bridge.repairGroup(req.body.issueId));
      } catch {
        return res.status(409).json({ error: '未能确认恢复。请刷新状态，检查机器人是否在群内及发言权限。' });
      }
    }
    if (req.body?.action) {
      if (!['cancel', 'retry'].includes(req.body.action) || typeof req.body.requestId !== 'string')
        return res.status(400).json({ error: '无效的指令操作' });
      try {
        return status(res, bridge.control(req.body.action, req.body.requestId));
      } catch {
        return res.status(409).json({ error: '指令已变化或过期，请刷新状态。' });
      }
    }
    try {
      return status(res, await bridge.follow(req.body));
    } catch {
      return res.status(400).json({
        error: '无法更新关注，请检查会话、飞书建群权限、平台自检和 30 个会话上限。续聊不可用时可先选仅通知。',
      });
    }
  });
};
