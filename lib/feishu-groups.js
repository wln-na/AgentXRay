const { randomUUID } = require('node:crypto');

const guidance = {
  disbanded: '群已解散。确认后将新建同类型私有群。',
  removed: '机器人不在群内。请先将机器人加回原群，再验证。',
  permission: '发送权限不可用。请检查应用权限和群内发言限制，再验证。',
};
const groupEvents = {
  'im.chat.disbanded_v1': 'disbanded',
  'im.chat.member.bot.deleted_v1': 'removed',
};

function failureKind(error) {
  const code = Number(error?.response?.data?.code ?? error?.data?.code ?? error?.code);
  if (code === 232009) return 'disbanded';
  if (code === 230002) return 'removed';
  if ([230006, 230027, 99991672].includes(code)) return 'permission';
}

function incident(kind, now) {
  return {
    id: randomUUID(),
    at: new Date(now).toISOString(),
    detail: guidance[kind],
    rebuild: kind === 'disbanded',
    kind,
  };
}

const plain = (content) => ({ tag: 'plain_text', content });
const column = (weight, elements) => ({ tag: 'column', width: 'weighted', weight, elements });
function repairButton(issue, name) {
  const label = issue.rebuild ? '重建群' : '验证原群';
  return {
    tag: 'button',
    text: plain(label),
    type: 'primary',
    width: 'fill',
    confirm: {
      title: plain(`${label} · ${name}`),
      text: plain(`${issue.detail}将发送一条群提示，不补发历史内容。`),
    },
    behaviors: [{ type: 'callback', value: { action: 'repairGroup', issueId: issue.id } }],
  };
}

function activity(time, now) {
  const elapsed = now - Date.parse(time);
  if (!Number.isFinite(elapsed) || elapsed < 0) return '活动时间未知';
  if (elapsed < 60000) return '刚刚活跃';
  if (elapsed < 3600000) return `${Math.floor(elapsed / 60000)} 分钟前活跃`;
  if (elapsed < 86400000) return `${Math.floor(elapsed / 3600000)} 小时前活跃`;
  return `${Math.floor(elapsed / 86400000)} 天前活跃`;
}

// Keep each card below the element/byte limits even for 30 long session names.
function sessionsCard(targets, cockpit, names, page, pages, now) {
  const elements = [];
  if (cockpit?.issue) {
    elements.push(
      { tag: 'div', text: plain(`驾驶舱 · ${cockpit.issue.detail}`) },
      repairButton(cockpit.issue, '驾驶舱')
    );
  } else if (cockpit?.url) {
    elements.push({ tag: 'markdown', content: `[打开驾驶舱](${cockpit.url})` });
  }
  for (const t of targets) {
    const title = t.title || '未命名会话';
    const info = [
      names[t.platform] || t.platform,
      t.sessionId.slice(-8),
      t.groupType === 'group' ? '普通群' : '话题群',
      t.reply ? '可回复' : '仅通知',
      activity(t.lastActivity, now),
    ].join(' · ');
    const actions = [];
    if (t.issue) actions.push(repairButton(t.issue, title));
    actions.push({
      tag: 'button',
      text: plain('解绑'),
      type: 'default',
      width: 'fill',
      confirm: {
        title: plain('确认解绑并取消待发指令？'),
        text: plain(`${title} · ${t.platform} · ${t.sessionId}\n已提交任务继续执行，保留现有群。`),
      },
      behaviors: [{ type: 'callback', value: { action: 'unbind', platform: t.platform, sessionId: t.sessionId } }],
    });
    const details = [{ tag: 'markdown', content: `**${title.replace(/[\\*_[\]()<>`~]/g, ' ')}**\n${info}` }];
    if (t.url && !t.issue?.rebuild) details.push({ tag: 'markdown', content: `[打开会话群](${t.url})` });
    if (t.issue || (t.error && !cockpit?.issue))
      details.push({ tag: 'div', text: plain(t.issue?.detail || '同步异常，请私聊 /check 检查配置。') });
    elements.push({ tag: 'column_set', flex_mode: 'stretch', columns: [column(3, details), column(1, actions)] });
  }
  if (pages > 1)
    elements.push({
      tag: 'markdown',
      content: [page > 1 && `上一页 /sessions ${page - 1}`, page < pages && `下一页 /sessions ${page + 1}`]
        .filter(Boolean)
        .join(' · '),
    });
  return {
    schema: '2.0',
    config: { width_mode: 'fill', enable_forward: false },
    header: {
      template: cockpit?.issue || targets.some((t) => t.error) ? 'orange' : 'blue',
      title: plain('当前绑定会话'),
      subtitle: plain(`第 ${page}/${pages} 页 · 异常优先 · 操作 5 分钟内有效`),
    },
    body: { elements },
  };
}

module.exports = { groupEvents, failureKind, incident, sessionsCard };
