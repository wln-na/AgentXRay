const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dest = path.join(os.homedir(), '.workbuddy', 'extensions-dev', 'agentxray-workbuddy');
fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
if (!fs.lstatSync(dest).isDirectory()) throw new Error('Invalid WorkBuddy extension directory');
for (const file of ['index.html', 'index.cjs', 'extension.json', 'distribution.request.json']) {
  const next = path.join(dest, `${file}.${process.pid}`);
  fs.copyFileSync(path.join(__dirname, '../lib/workbuddy-extension', file), next, fs.constants.COPYFILE_EXCL);
  fs.renameSync(next, path.join(dest, file));
}
console.log('AgentXRay 扩展已安装，请正常重启 WorkBuddy。');
