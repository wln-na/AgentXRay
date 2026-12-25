const { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } = require('node:crypto');

const TTL = 30 * 60_000;
const LIMIT = 10;
const labels = {
  queued: '排队中',
  sending: '正在提交',
  accepted: '已提交，等待执行证据',
  running: '执行中',
  replied: '已回复，等待投递',
  delivered: '飞书已送达',
  partial: '投递不完整，请检查群状态',
  cancelled: '已取消',
  expired: '等待超时，未提交',
  unknown: '送达未知，请核对原会话，勿重复发送',
  failed: '提交失败',
  rejected: '未提交',
  interrupted: '执行失败或中断',
};
const reasons = {
  session_transport_unavailable: '请检查原生应用或插件连接',
  session_cwd_unavailable: '请恢复会话工作目录',
  codex_app_server_unavailable: '请打开 Codex 后重试',
  codex_thread_resume_failed: '请在 Codex 恢复原会话',
  session_archived: '会话已归档',
  session_deleted: '会话已删除',
  session_not_found: '找不到原会话',
  invalid_prompt: '指令格式或长度不符合要求',
  limit: '队列已满，请先取消待发指令',
  invalid_binding: '绑定已解除或停用',
  unreadable: '无法恢复待发内容，请重新输入',
  writer_wait: '原会话仍被占用，已降低重试频率。可在 /queue 取消，不要重复提交。',
  delivery_failed: '部分飞书投递失败，将重试',
};
const retryable = new Set([
  'session_transport_unavailable',
  'session_cwd_unavailable',
  'codex_app_server_unavailable',
  'codex_thread_resume_failed',
]);
const tracking = new Set(['sending', 'accepted', 'running', 'unknown', 'replied']);
const digest = (text) => createHash('sha256').update(text.trim()).digest('hex');

// Bind the encrypted prompt to this owner, binding generation and request.
// No decrypted text enters status responses, receipts, or error messages.
function vault(credentials) {
  const key = hkdfSync(
    'sha256',
    credentials.appSecret,
    credentials.appId,
    `agentxray.queue.v1:${credentials.owner}`,
    32
  );
  const aad = (r) => Buffer.from(JSON.stringify([r.binding, r.platform, r.sessionId, r.requestId, r.expires]));
  return {
    seal(r, text) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(aad(r));
      return Buffer.concat([iv, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
    },
    open(r) {
      const buf = Buffer.from(r.payload, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      decipher.setAAD(aad(r));
      decipher.setAuthTag(buf.subarray(-16));
      return Buffer.concat([decipher.update(buf.subarray(12, -16)), decipher.final()]).toString('utf8');
    },
  };
}

function createQueue({
  data,
  credentials,
  clock,
  save,
  compose,
  stopped,
  notify,
  updateStatus = null,
  preview = null,
}) {
  const box = vault(credentials);
  const active = new Set();
  const rows = (data.commands ??= []);
  const targetOf = (r) =>
    data.targets.find((t) => t.id === r.binding && t.platform === r.platform && t.sessionId === r.sessionId);
  const valid = (r) => credentials.replies && targetOf(r)?.reply;
  const waiting = (t) => rows.filter((r) => r.binding === t.id && r.status === 'queued');
  const iso = () => new Date(clock()).toISOString();

  // One request in flight per message. A delayed old response must never overwrite a final status.
  const patches = new WeakMap();
  function refreshCard(r) {
    if (!r.statusMessageId || !updateStatus || stopped() || r.status === 'sending') return;
    const item = view(r);
    const signature = JSON.stringify([item.status, item.detail, item.position, item.canRetry]);
    let patch = patches.get(r);
    if (!patch) {
      patch = {};
      patches.set(r, patch);
    }
    if (signature === patch.latest) return;
    patch.latest = signature;
    patch.item = item;
    if (patch.running) return;
    patch.running = true;
    void (async () => {
      try {
        while (patch.item && !stopped()) {
          const next = patch.item;
          patch.item = null;
          try {
            await updateStatus(r, next);
            if (r.cardFailed && !stopped()) {
              delete r.cardFailed;
              save();
            }
          } catch {
            if (!patch.item) patch.latest = null;
            if (!stopped()) {
              r.cardFailed = true;
              save();
            }
          }
        }
      } finally {
        patch.running = false;
      }
    })().catch(() => console.warn('[Feishu] 指令卡状态保存失败。'));
  }

  function update(r, status, code) {
    r.status = status;
    if (status !== 'queued') delete r.retryAt;
    r.updatedAt = iso();
    r.code = Object.hasOwn(reasons, code) ? code : undefined;
    if (status !== 'queued' && !(status === 'failed' && retryable.has(code))) delete r.payload;
    if (!tracking.has(status)) delete r.digest;
    for (const inbound of [data.lastInbound, targetOf(r)?.lastInbound]) {
      if (inbound?.requestId === r.requestId) inbound.status = status;
    }
    save();
    refreshCard(r);
    if (!['queued', 'sending'].includes(status)) {
      for (const other of rows) if (other.binding === r.binding && other.status === 'queued') refreshCard(other);
    }
  }

  function prune() {
    let completed = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (
        r.payload ||
        active.has(r.binding) ||
        (tracking.has(r.status) && clock() - Date.parse(r.updatedAt) < 86400000)
      )
        continue;
      if (++completed > 20) rows.splice(i, 1);
    }
  }

  function sweep() {
    for (const r of rows) {
      if (!r.payload) continue;
      if (!valid(r)) update(r, 'cancelled', 'invalid_binding');
      else if (clock() >= r.expires) {
        const queued = r.status === 'queued';
        delete r.payload;
        update(r, queued ? 'expired' : 'failed', r.code);
        if (queued) alert(r);
      }
    }
    prune();
  }

  function view(r) {
    const queue = rows.filter((x) => x.binding === r.binding && x.status === 'queued');
    return {
      platform: r.platform,
      sessionId: r.sessionId,
      requestId: r.requestId,
      route: r.route,
      at: r.at,
      updatedAt: r.updatedAt,
      status: r.status,
      label: labels[r.status],
      detail: reasons[r.code],
      // A bounded, redacted excerpt produced when the command was accepted.
      // It identifies the instruction; the raw prompt stays in the payload.
      preview: typeof r.preview === 'string' ? r.preview : undefined,
      position: r.status === 'queued' ? queue.indexOf(r) + 1 : undefined,
      expiresAt: r.payload ? new Date(r.expires).toISOString() : undefined,
      canRetry: r.status === 'failed' && !!r.payload && valid(r) && clock() < r.expires,
      noticeFailed: r.cardFailed || r.noticeFailed,
      sessionSent: r.sessionSent,
      cockpitSent: r.cockpitSent,
    };
  }
  function list(target) {
    const all = rows.filter((r) => !target || r.binding === target.id).reverse();
    return all.filter((r, i) => i < 20 || r.payload || r.status === 'sending').map(view);
  }
  function attachStatusMessage(requestId, messageId) {
    const r = rows.find((item) => item.requestId === requestId);
    if (!r || typeof messageId !== 'string' || !messageId) return false;
    r.statusMessageId = messageId;
    save();
    refreshCard(r);
    return true;
  }
  function alert(r) {
    const t = targetOf(r);
    if (!t || stopped()) return;
    const item = view(r);
    void notify(
      t,
      r,
      [item.preview ? `「${item.preview}」` : '', item.label, item.detail, item.canRetry ? '可在 /queue 中重试' : '']
        .filter(Boolean)
        .join(' · ')
    ).catch(() => {
      r.noticeFailed = true;
      save();
    });
  }

  // An interrupted send may have reached the native app. Never restore it as pending.
  for (const r of rows) if (r.status === 'sending') update(r, 'unknown');

  async function dispatch(r, t, prompt) {
    if (stopped() || !valid(r) || r.status !== 'queued') return;
    active.add(t.id);
    try {
      r.digest = digest(prompt);
      r.baseline = t.cursor?.count;
      update(r, 'sending');
      let result;
      try {
        result = await compose.send({
          platform: t.platform,
          sessionId: t.sessionId,
          prompt,
          request_id: r.attempt ? `${r.requestId}-${r.attempt}` : r.requestId,
        });
      } catch {
        result = { body: { code: 'delivery_unknown' } };
      }
      if (r.status !== 'sending') return result;
      const { accepted, code } = result?.body || {};
      if (accepted === true) update(r, 'accepted');
      else if (!code || code === 'delivery_unknown') update(r, 'unknown');
      else if (code === 'session_busy' || code === 'send_in_progress' || retryable.has(code)) {
        if (!valid(r)) update(r, 'cancelled', 'invalid_binding');
        else if (clock() >= r.expires) update(r, 'expired');
        else {
          r.payload = box.seal(r, prompt);
          // Native busy rejections can themselves be cached receipts.
          if (code === 'session_busy') r.attempt++;
          const repeatedBusy = code === 'session_busy' && r.attempt >= 3;
          if (repeatedBusy) r.retryAt = clock() + Math.min(60000, 5000 * 2 ** Math.min(4, r.attempt - 2));
          update(r, retryable.has(code) ? 'failed' : 'queued', repeatedBusy ? 'writer_wait' : code);
        }
      } else update(r, 'failed', code);
      return result;
    } finally {
      active.delete(t.id);
    }
  }

  async function submit(t, inbound, prompt) {
    sweep();
    const prior = rows.find((r) => r.requestId === inbound.requestId);
    if (prior) return { duplicate: true };
    const count = waiting(t).length + Number(active.has(t.id));
    const r = {
      binding: t.id,
      platform: t.platform,
      sessionId: t.sessionId,
      requestId: inbound.requestId,
      route: inbound.route,
      at: inbound.at,
      expires: clock() + TTL,
      attempt: 0,
      status: 'queued',
      preview: typeof preview === 'function' && typeof prompt === 'string' ? preview(prompt) || undefined : undefined,
    };
    rows.push(r);
    let result;
    if (count >= LIMIT) update(r, 'rejected', 'limit');
    else if (prompt.length > (t.platform === 'dsh' ? 32000 : 100000) || prompt.includes('\0'))
      update(r, 'rejected', 'invalid_prompt');
    else if (count) {
      r.payload = box.seal(r, prompt);
      update(r, 'queued');
    } else result = await dispatch(r, t, prompt);
    return { item: view(r), result };
  }

  async function drain(t) {
    const r = waiting(t)[0];
    if (!r || active.has(t.id) || stopped() || !valid(r) || r.retryAt > clock()) return;
    if (compose.capability) {
      const check = await compose.capability({ platform: t.platform, sessionId: t.sessionId });
      if (check.body?.busy) return;
      if (!check.body?.supported && r.status === 'queued' && valid(r)) {
        update(r, 'failed', check.body?.code);
        alert(r);
        return;
      }
    }
    if (stopped() || r.status !== 'queued' || !valid(r) || active.has(t.id) || r.expires <= clock()) return;
    let prompt;
    try {
      prompt = box.open(r);
    } catch {
      update(r, 'failed', 'unreadable');
      alert(r);
      return;
    }
    await dispatch(r, t, prompt);
    if (['failed', 'unknown', 'expired'].includes(r.status)) alert(r);
  }

  function control(action, id, target) {
    const matches = rows.filter(
      (r) =>
        (!target || r.binding === target.id) &&
        (r.requestId === id || (/^[a-f0-9]{8}$/.test(id) && r.requestId.endsWith(id)))
    );
    const r = matches.length === 1 ? matches[0] : null;
    if (!r || !valid(r) || !r.payload || clock() >= r.expires) return null;
    if (action === 'cancel' && r.status === 'queued') update(r, 'cancelled');
    else if (action === 'retry' && view(r).canRetry && waiting(targetOf(r)).length < LIMIT) {
      rows.splice(rows.indexOf(r), 1);
      rows.push(r);
      r.attempt++;
      update(r, 'queued');
    } else return null;
    return view(r);
  }

  function observe(t, evidence, notice) {
    if (!evidence) return;
    const r = rows.findLast(
      (x) =>
        x.binding === t.id &&
        tracking.has(x.status) &&
        x.digest === evidence.digest &&
        evidence.position > x.baseline &&
        (!x.position || x.position === evidence.position)
    );
    if (!r) return;
    r.position = evidence.position;
    update(r, notice ? 'replied' : 'running');
    return r;
  }
  function delivery(r, delivery, finished, failed, incomplete = false) {
    if (!r) return;
    r.sessionSent = !!(delivery.session || delivery.dm);
    r.cockpitSent = !!delivery.cockpit;
    update(
      r,
      finished ? (failed ? 'interrupted' : incomplete ? 'partial' : 'delivered') : 'replied',
      finished ? undefined : 'delivery_failed'
    );
  }
  return { submit, drain, control, list, sweep, observe, delivery, attachStatusMessage };
}

module.exports = { createQueue };
