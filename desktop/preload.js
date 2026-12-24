// AgentXRay 桌面宠物壳 —— preload（contextBridge 桥）。
//
// 只暴露最小面：渲染层只能「表达意图」与「订阅推送」，**无 Node、无任意 IPC、无任意 URL**。
// 主进程不接受 renderer 传入的任意 URL/命令（open-session 只接受 {platform,sessionId,agent}）。
//
// 暴露面（window.pet）：
//   getInfo()                  → Promise<{host,port,geom,grid,states,skin,debug}>
//   onWorkItems(cb)           → off()   // 有序事项显示快照
//   openWorkItem({workItemId}) → Promise // 进入注意力对应事项
//   openSession({platform,sessionId,agent}) → Promise<OpenSessionResult>   // N1：只跳转，永不回复
//   ignoreSession({platform,sessionId,agent,durationMs?}) → Promise        // 忽略该会话（气泡不再提醒）
//   setInteractive(bool)       → Promise<true>                             // pointer 是否在热区
//   drag({phase:'start'|'end'})→ Promise<true>                             // ⌘/右键拖动移动窗口
//   toggleVisible(visible?)    → Promise<{visible, userHidden}>              // 宠物上的隐藏按钮（省略参数 = 取反）
//   onState(cb)                → off()   // 主进程推送 pet:state
//   onStatus(cb)               → off()   // pet:status {connected}
//   onFullscreen(cb)           → off()   // pet:fullscreen {hidden}
//   onVisible(cb)              → off()   // pet:visible {visible, reason}（用户主动隐藏/显示）
//   onOpenResult(cb)           → off()   // pet:open-result（短暂气泡反馈）
//   getVoice()                 → Promise<{enabled, catalog}>               // 当前语音总开关 + 音色表
//   setVoice(enabled)          → Promise<{enabled}>                        // 写回服务端共享开关
//   speak(text)                → Promise<{ok, reason?}>                    // 主进程合成并播放（含回落）

const { contextBridge, ipcRenderer } = require('electron');

const ALLOWED_PUSH = new Set([
  'pet:state',
  'pet:work-items',
  'pet:status',
  'pet:fullscreen',
  'pet:visible',
  'pet:open-result',
  'pet:geom',
  'pet:drag-cancel',
  'pet:voice',
  'pet:voice-speak',
  'pet:voice-stop',
]);

function subscribe(channel, cb) {
  if (!ALLOWED_PUSH.has(channel) || typeof cb !== 'function') return () => {};
  const listener = (_event, payload) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('pet', {
  getInfo: () => ipcRenderer.invoke('pet:get-info'),
  openWorkItem: (payload) => ipcRenderer.invoke('pet:open-work-item', payload),
  onWorkItems: (cb) => subscribe('pet:work-items', cb),
  openSession: (payload) => ipcRenderer.invoke('pet:open-session', payload),
  ignoreSession: (payload) => ipcRenderer.invoke('pet:ignore-session', payload),
  setInteractive: (value) => ipcRenderer.invoke('pet:set-interactive', !!value),
  drag: (payload) => ipcRenderer.invoke('pet:drag', payload),
  setExpanded: (value) => ipcRenderer.invoke('pet:set-expanded', !!value),
  toggleVisible: (value) => ipcRenderer.invoke('pet:toggle-visible', typeof value === 'boolean' ? value : undefined),
  onState: (cb) => subscribe('pet:state', cb),
  onGeom: (cb) => subscribe('pet:geom', cb),
  onDragCancel: (cb) => subscribe('pet:drag-cancel', cb),
  onStatus: (cb) => subscribe('pet:status', cb),
  onFullscreen: (cb) => subscribe('pet:fullscreen', cb),
  onVisible: (cb) => subscribe('pet:visible', cb),
  onOpenResult: (cb) => subscribe('pet:open-result', cb),
  onVoice: (cb) => subscribe('pet:voice', cb),
  onVoiceSpeak: (cb) => subscribe('pet:voice-speak', cb),
  onVoiceStop: (cb) => subscribe('pet:voice-stop', cb),
  reportVoicePlayback: (payload) => ipcRenderer.invoke('pet:voice-playback-ack', payload),
  getVoice: () => ipcRenderer.invoke('pet:voice-get'),
  setVoice: (value) => ipcRenderer.invoke('pet:voice-set', !!value),
  speak: (text) => ipcRenderer.invoke('pet:voice-speak', typeof text === 'string' ? text : ''),
});
