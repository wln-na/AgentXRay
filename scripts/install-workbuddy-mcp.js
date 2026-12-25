const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const configPath = path.join(os.homedir(), '.workbuddy', 'mcp.json');
const projectScript = path.join(__dirname, 'agentxray-mcp.mjs');
const configDir = path.dirname(configPath);

fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
let config = { mcpServers: {} };
try {
  config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
if (!isMap(config) || (config.mcpServers !== undefined && !isMap(config.mcpServers))) {
  throw new Error('WorkBuddy 连接器配置格式异常，已保留原文件。');
}
config.mcpServers ??= {};
const previous = config.mcpServers.agentxray;
if (previous !== undefined && previous?.args?.[0] !== projectScript) {
  throw new Error('已有同名 agentxray 连接器指向其他程序，已保留原配置。');
}
config.mcpServers.agentxray = {
  args: [projectScript],
  command: process.execPath,
  type: 'stdio',
};
const temp = `${configPath}.${process.pid}.${Date.now()}.tmp`;
fs.writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
fs.renameSync(temp, configPath);
console.log(`已写入 ${configPath}。请在 WorkBuddy 的「连接器 → 自定义连接器」检查并信任 agentxray。`);
