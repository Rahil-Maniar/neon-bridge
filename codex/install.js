const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const dest = path.join(home, 'skills', 'consult-models');
const source = path.join(__dirname, 'consult-models');
const scripts = path.join(dest, 'scripts');
const bridge = path.join(__dirname, '..', 'bridge');
if (fs.existsSync(dest) && !fs.existsSync(path.join(dest, '.neon-bridge'))) {
  throw new Error('Another skill already exists at ' + dest);
}
fs.mkdirSync(scripts, { recursive: true });
fs.writeFileSync(path.join(dest, '.neon-bridge'), 'Installed by neon-bridge');
for (const file of fs.readdirSync(bridge).filter(name => name.endsWith('.js'))) {
  fs.copyFileSync(path.join(bridge, file), path.join(scripts, file));
}
fs.cpSync(source, dest, { recursive: true });
console.log('Installed ' + dest);
