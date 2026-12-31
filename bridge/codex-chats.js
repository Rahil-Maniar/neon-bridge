#!/usr/bin/env node
// Browse the Codex projects and chats on this computer. Only reads: nothing is sent to Codex's model.
//
//   node codex-chats.js projects                    folders with Codex chats, most recent first
//   node codex-chats.js list DIR                    chats in one project folder
//   node codex-chats.js read ID [--max CHARS]       what the user and Codex said (default 40000, newest kept)
//
// Add --json for raw output. To continue a chat: consult.js --project DIR --chat ID codex "..."
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { redact } = require('./chat');
const { projectFolder, codexBin, uuid } = require('./project');

const SOURCES = ['vscode', 'cli', 'exec', 'appServer']; // leaves out subagents

// Talk to Codex's own app server over stdio, so its storage format stays its business.
async function withCodex(work, exe = codexBin()) {
  const child = spawn(exe, ['app-server', '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks'],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map();
  let next = 0, buffer = '', failure;
  const fail = message => {
    failure ||= new Error(message);
    for (const { reject } of waiting.values()) reject(failure);
    waiting.clear();
  };
  child.on('error', error => fail('Could not start Codex: ' + error.message));
  child.on('exit', () => fail('Codex closed unexpectedly'));
  child.stdin.on('error', () => {});
  child.stdout.setEncoding('utf8').on('data', data => {
    buffer += data;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const request = !message.method && waiting.get(message.id);
      if (!request) continue;
      waiting.delete(message.id);
      if (message.error) request.reject(new Error('Codex: ' + message.error.message));
      else request.resolve(message.result);
    }
  });
  const timer = setTimeout(() => fail('Codex did not answer in time'), 60000);
  const call = (method, params) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    waiting.set(++next, { resolve, reject });
    child.stdin.write(JSON.stringify({ id: next, method, params }) + '\n');
  });
  try {
    await call('initialize', { clientInfo: { name: 'neon-bridge', version: '1' }, capabilities: { experimentalApi: true } });
    child.stdin.write('{"method":"initialized"}\n');
    return await work(call);
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

const plain = dir => String(dir).replace(/^\\\\\?\\(?!UNC\\)/, '');
const key = dir => {
  const folder = plain(dir).replace(/(?<=[^\\/:])[\\/]+$/, '');
  return process.platform === 'win32' ? folder.replace(/\//g, '\\').toLowerCase() : folder;
};
const title = thread => redact(String(thread.name || thread.preview || '(untitled)').replace(/\s+/g, ' ').trim()).text.slice(0, 100);
const date = seconds => new Date(seconds * 1000).toISOString();

async function allThreads(call) {
  const threads = [];
  let cursor = null;
  do {
    const page = await call('thread/list', { cursor, limit: 100, sortKey: 'updated_at', sourceKinds: SOURCES, modelProviders: [], useStateDbOnly: true });
    threads.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor);
  return threads;
}

async function projects(call) {
  const names = new Map();
  // Named projects are optional: older Codex versions don't have them.
  try {
    for (const project of (await call('project/list', {})).data) {
      for (const root of project.roots) if (root.path) names.set(key(root.path), project.name);
    }
  } catch {}
  const found = new Map();
  for (const thread of await allThreads(call)) {
    const id = key(thread.cwd);
    const entry = found.get(id) || { folder: plain(thread.cwd), name: names.get(id) || null, chats: 0, updatedAt: 0, exists: fs.existsSync(thread.cwd) };
    entry.chats++;
    entry.updatedAt = Math.max(entry.updatedAt, thread.updatedAt);
    found.set(id, entry);
  }
  return [...found.values()].sort((a, b) => b.updatedAt - a.updatedAt).map(p => ({ ...p, updatedAt: date(p.updatedAt) }));
}

async function list(call, dir) {
  // A deleted project folder can still have chats.
  const folder = key(fs.existsSync(dir) ? projectFolder(dir) : dir);
  const same = cwd => key(cwd) === folder || (fs.existsSync(cwd) && key(fs.realpathSync.native(cwd)) === folder);
  return (await allThreads(call)).filter(thread => same(thread.cwd))
    .map(thread => ({ id: thread.id, title: title(thread), updatedAt: date(thread.updatedAt) }));
}

async function read(call, id, max = 40000) {
  if (!uuid.test(id)) throw new Error('Expected a chat ID from "list"');
  if (!(max > 0)) throw new Error('Expected --max to be a positive number');
  const { thread } = await call('thread/read', { threadId: id, includeTurns: true });
  const blocks = [];
  for (const turn of thread.turns) {
    const replies = turn.items.filter(item => item.type === 'agentMessage' && item.text?.trim());
    const finals = replies.filter(item => item.phase !== 'commentary');
    const keep = new Set(finals.length ? finals : replies.slice(-1));
    for (const item of turn.items) {
      const text = item.type === 'userMessage'
        ? item.content.map(part => part.type === 'text' ? part.text : '[' + part.type + ']').join('\n')
        : keep.has(item) ? item.text : '';
      if (text.trim()) blocks.push((item.type === 'userMessage' ? '## User\n\n' : '## Codex\n\n') + text.trim());
    }
  }
  // Redact before cutting, so a cut can't split a secret and hide it from the patterns.
  const { text, count } = redact(blocks.join('\n\n'));
  const shortened = text.length > max;
  return { id: thread.id, title: title(thread), folder: plain(thread.cwd), updatedAt: date(thread.updatedAt),
    redactions: count, shortened, text: shortened ? '…' + text.slice(-max) : text };
}

// Refuse a chat from another folder, so the wrong project is never continued.
async function checkChat(id, folder, run = withCodex) {
  const chats = await run(call => list(call, folder));
  if (!chats.some(chat => chat.id === id)) throw new Error('No Codex chat ' + id + ' in ' + folder);
}

async function main(argv, run = withCodex) {
  const args = [...argv];
  const json = args.includes('--json');
  if (json) args.splice(args.indexOf('--json'), 1);
  let max;
  if (args.includes('--max')) max = Number(args.splice(args.indexOf('--max'), 2)[1]);
  const [command, target] = args;
  let result, text;
  if (command === 'projects' && args.length === 1) {
    result = await run(projects);
    text = result.map(p => `${p.updatedAt.slice(0, 10)}  ${p.chats} chat${p.chats === 1 ? '' : 's'}  ${p.folder}${p.name ? '  (' + p.name + ')' : ''}${p.exists ? '' : '  [folder missing]'}`).join('\n');
  } else if (command === 'list' && args.length === 2) {
    result = await run(call => list(call, target));
    text = result.map(c => `${c.id}  ${c.updatedAt.slice(0, 16).replace('T', ' ')}  ${c.title}`).join('\n');
  } else if (command === 'read' && args.length === 2) {
    result = await run(call => read(call, target, max));
    text = `# ${result.title}\n${result.folder} | ${result.updatedAt} | ${result.redactions} secret(s) redacted${result.shortened ? ' | older part left out' : ''}\n\n${result.text}`;
  } else {
    throw new Error('Usage: node codex-chats.js projects | list DIR | read ID [--max CHARS] [--json]');
  }
  return json ? JSON.stringify(result, null, 2) : text || 'No Codex chats found';
}

if (require.main === module) {
  main(process.argv.slice(2)).then(text => console.log(text), error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { main, checkChat };
