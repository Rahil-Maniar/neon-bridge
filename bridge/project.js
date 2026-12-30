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

// Codex --json output: one event per line. The last agent message is the answer.
function parseCodex(output) {
  let session, text = '', error;
  for (const line of output.split(/\r?\n/)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === 'thread.started') session = event.thread_id;
    else if (event?.type === 'item.completed' && event.item?.type === 'agent_message') text = String(event.item.text || '').trim();
    else if (event?.type === 'turn.failed') error = event.error?.message || 'Codex turn failed';
  }
  return { session, text, error };
}

function parseClaude(output) {
  let reply;
  try { reply = JSON.parse(output); } catch { return { text: output, error: 'Expected Claude JSON' }; }
  return {
    session: reply?.session_id,
    text: typeof reply?.result === 'string' ? reply.result.trim() : '',
    error: reply?.is_error ? 'Claude returned an incomplete project reply' : undefined,
  };
}

const CLIENTS = {
  claude: {
    name: 'Claude', store: 'claude-projects', parse: parseClaude,
    latest: ['--continue'], resume: id => ['--resume', id],
    missing: (id, result) => [result.diagnostics, result.answer].includes('No conversation found with session ID: ' + id),
  },
  codex: {
    name: 'Codex', store: 'codex-projects', parse: parseCodex,
    // --last only considers this folder, and starts a new chat if there is none.
    latest: ['resume', '--last'], resume: id => ['resume', id],
    missing: (id, result) => !result.answer && (result.diagnostics || '').includes('no rollout found for thread id ' + id),
  },
};

// Let the client locate the first conversation. Pin the returned ID so unrelated
// future chats in the same folder never take over an established collaboration.
async function projectChat(folder, fresh, send, store, target = 'claude') {
  const client = CLIENTS[target];
  store ??= path.join(HOME, client.store);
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
      if (typeof id !== 'string' || !uuid.test(id)) throw new Error('Invalid ' + client.name + ' session. Use --new to reset.');
    }
    let mode = fresh ? 'new' : id ? 'resume' : 'continue';
    let result = await send(id ? client.resume(id) : fresh ? [] : client.latest);
    // Only retry a definite lookup failure, never a timeout or provider error.
    if (id && result.failure && client.missing(id, result)) {
      result = await send([]);
      mode = 'replaced missing session';
    }
    if (result.failure && !result.answer) return result;
    const { session, text, error } = client.parse(result.answer);
    result.answer = text;
    if (error || result.failure || !text || !uuid.test(session)) {
      result.failure = error || result.failure || client.name + ' returned an incomplete project reply';
      return result;
    }
    const tmp = file + '.' + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify({ session }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
    result.diagnostics = [result.diagnostics, 'Project chat (' + mode + '): ' + session].filter(Boolean).join('\n');
    return result;
  } finally {
    fs.unlinkSync(lock);
  }
}

module.exports = { projectFolder, projectChat, parseCodex };
