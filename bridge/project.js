const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { HOME } = require('./config');

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function projectFolder(dir) {
  if (typeof dir !== 'string' || !dir.trim()) throw new Error('Expected a project directory');
  const folder = fs.realpathSync.native(dir);
  if (!fs.statSync(folder).isDirectory()) throw new Error('Not a project directory: ' + dir);
  return folder;
}

// Let Claude locate the first conversation. Pin the returned ID so unrelated
// future chats in the same folder never take over an established collaboration.
async function projectChat(folder, fresh, send, store = path.join(HOME, 'claude-projects')) {
  const key = process.platform === 'win32' ? folder.toLowerCase() : folder;
  const file = path.join(store, createHash('sha256').update(key).digest('hex') + '.json');
  fs.mkdirSync(store, { recursive: true, mode: 0o700 });
  const lock = file + '.lock';
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('Project chat busy. If interrupted, verify the PID before removing ' + lock);
  }
  try {
    let id;
    if (!fresh && fs.existsSync(file)) {
      id = JSON.parse(fs.readFileSync(file, 'utf8')).session;
      if (typeof id !== 'string' || !uuid.test(id)) throw new Error('Invalid Claude session. Use --new to reset.');
    }
    let mode = fresh ? 'new' : id ? 'resume' : 'continue';
    let result = await send(id ? ['--resume', id] : fresh ? [] : ['--continue']);
    // Only retry a definite lookup failure, never a timeout or provider error.
    const missing = 'No conversation found with session ID: ' + id;
    if (id && result.failure && [result.diagnostics, result.answer].includes(missing)) {
      result = await send([]);
      mode = 'replaced missing session';
    }
    if (result.failure && !result.answer) return result;
    let reply;
    try { reply = JSON.parse(result.answer); }
    catch { return { ...result, failure: result.failure || 'Expected Claude JSON' }; }
    result.answer = typeof reply?.result === 'string' ? reply.result.trim() : '';
    if (result.failure || reply?.is_error || !result.answer || !uuid.test(reply.session_id)) {
      result.failure ||= 'Claude returned an incomplete project reply';
      return result;
    }
    const session = reply.session_id;
    const tmp = file + '.' + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify({ session }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
    result.diagnostics = [result.diagnostics, 'Project chat (' + mode + '): ' + session].filter(Boolean).join('\n');
    return result;
  } finally {
    fs.unlinkSync(lock);
  }
}

module.exports = { projectFolder, projectChat };
