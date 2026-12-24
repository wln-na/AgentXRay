function commandText(item) {
  const time = new Date(item.at).toLocaleTimeString('zh-CN', { hour12: false });
  const position = item.position ? ` · 第 ${item.position} 位` : '';
  const number = item.requestId.slice(-8);
  const lines = [
    `${time} · ${item.platform} · ${item.sessionId.slice(-8)} · ${number}`,
    item.preview ? `「${item.preview}」` : '',
    `${item.label}${position}`,
    item.detail,
  ];
  if (item.position) lines.push(`取消请发 /cancel ${number}`);
  if (item.canRetry) lines.push(`重试请发 /retry ${number}`);
  return lines.filter(Boolean).join('\n');
}

function commandCard(items) {
  const elements = [];
  for (const item of items) {
    const text = commandText(item);
    elements.push({ tag: 'div', text: { tag: 'plain_text', content: text } });
    if (item.position || item.canRetry) {
      const title = item.position ? '取消排队' : '重新排队';
      elements.push({
        tag: 'button',
        text: { tag: 'plain_text', content: title },
        type: 'default',
        confirm: {
          title: { tag: 'plain_text', content: `确认${title}？` },
          text: { tag: 'plain_text', content: text },
        },
        behaviors: [
          { type: 'callback', value: { action: item.position ? 'cancel' : 'retry', requestId: item.requestId } },
        ],
      });
    }
  }
  return {
    schema: '2.0',
    config: { enable_forward: false, width_mode: 'fill' },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: '指令状态' },
      subtitle: { tag: 'plain_text', content: '按接收时间倒序 · 发送 /queue 刷新' },
    },
    body: { elements },
  };
}

function commandStatusCard(item) {
  const position = item.position ? ` · 第 ${item.position} 位` : '';
  const detail = item.detail ? `\n${item.detail}` : '';
  return {
    schema: '2.0',
    config: { enable_forward: false, width_mode: 'fill', update_multi: true },
    header: {
      template: item.status === 'failed' || item.status === 'interrupted' ? 'red' : 'blue',
      title: { tag: 'plain_text', content: 'AgentXRay · 指令状态' },
      subtitle: { tag: 'plain_text', content: item.label || '处理中' },
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: [
            `**${item.platform} · ${item.sessionId.slice(-8)}**`,
            item.preview ? `指令：「${item.preview}」` : '',
            `状态：${item.label || item.status}${position}`,
            detail.trim(),
            item.status === 'queued' ? '发送 /queue 查看全部指令。' : '',
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ],
    },
  };
}

module.exports = { commandText, commandCard, commandStatusCard };
