const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { main, checkChat } = require('../bridge/codex-chats');
const { main: consult } = require('../bridge/consult');
const { projectChat } = require('../bridge/project');

const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];

function setup(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'codex chats ')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const gone = path.join(dir, 'gone');
  const thread = (id, cwd, updatedAt, name) => ({ id, cwd, updatedAt, name, preview: 'First\nmessage' });
  const pages = { first: [thread(a, dir, 300, 'Fix parser'), thread(b, gone, 200, null)], second: [thread(c, dir, 100, null)] };
  const call = async (method, params) => {
    if (method === 'project/list') return { data: [{ name: 'Demo', roots: [{ path: dir }] }] };
    if (method === 'thread/list') return params.cursor ? { data: pages.second, nextCursor: null } : { data: pages.first, nextCursor: 'next' };
    assert.equal(method, 'thread/read');
    const text = value => ({ type: 'userMessage', content: [{ type: 'text', text: value }, { type: 'localImage' }] });
    const reply = (value, phase) => ({ type: 'agentMessage', text: value, phase });
    return { thread: { ...pages.first[0], turns: [
      { items: [text('Fix it. password=hunter2hunter2'), reply('Looking...', 'commentary'), { type: 'commandExecution', aggregatedOutput: 'tool noise' }, reply('Fixed.', 'final_answer')] },
      { items: [text('More?'), reply('Interrupted note', 'commentary')] },
    ] } };
  };
  return { dir, gone, call, run: work => work(call) };
}

test('projects group chats across pages by folder, newest first', async t => {
  const { dir, gone, run } = setup(t);
  const result = JSON.parse(await main(['projects', '--json'], run));
  assert.deepEqual(result.map(p => [p.folder, p.name, p.chats, p.exists]), [[dir, 'Demo', 2, true], [gone, null, 1, false]]);
});

test('projects still work when Codex has no named projects', async t => {
  const { call } = setup(t);
  const old = (method, params) => method === 'project/list' ? Promise.reject(new Error('unknown method')) : call(method, params);
  assert.equal(JSON.parse(await main(['projects', '--json'], work => work(old))).length, 2);
});

test('list only shows one folder, including a deleted one', async t => {
  const { dir, gone, run } = setup(t);
  const ids = async folder => JSON.parse(await main(['list', folder, '--json'], run)).map(chat => chat.id);
  assert.deepEqual(await ids(dir), [a, c]);
  assert.deepEqual(await ids(dir + path.sep), [a, c]);
  assert.deepEqual(await ids(gone), [b]);
  assert.match(await main(['list', dir], run), /First message/);
});

test('read keeps the conversation, drops tool output and redacts secrets', async t => {
  const { run } = setup(t);
  const text = await main(['read', a], run);
  for (const kept of ['Fix it.', '[localImage]', 'Fixed.', 'Interrupted note', '1 secret(s)']) assert.ok(text.includes(kept), kept);
  for (const dropped of ['hunter2', 'Looking...', 'tool noise']) assert.ok(!text.includes(dropped), dropped);
  const short = JSON.parse(await main(['read', a, '--max', '20', '--json'], run));
  assert.ok(short.shortened && short.text.endsWith('Interrupted note'));
});

test('invalid requests fail before starting Codex', async () => {
  const never = () => assert.fail('started Codex');
  for (const args of [[], ['other'], ['list'], ['read']]) await assert.rejects(main(args, never), /Usage/);
  await assert.rejects(main(['read', 'not-an-id'], work => work(never)), /chat ID/);
});

test('a chosen chat must belong to the project and is passed to Codex', async t => {
  const { dir, run } = setup(t);
  await checkChat(a, dir, run);
  await assert.rejects(checkChat(b, dir, run), /No Codex chat/);
  const check = (id, folder) => checkChat(id, folder, run);
  const seen = await consult(['--project', dir, '--chat', a, 'codex', 'hi'], null, (...args) => args, check);
  assert.deepEqual(seen, [['codex', 'hi', dir, false, a]]);
  const never = () => assert.fail('asked Codex');
  await assert.rejects(consult(['--project', dir, '--chat', b, 'codex', 'hi'], null, never, check), /No Codex chat/);
  await assert.rejects(consult(['--project', dir, '--chat', a, 'claude', 'hi'], null, never, check), /requires codex/);
  await assert.rejects(consult(['--project', dir, '--chat', '--last', 'codex', 'hi'], null, never, check), /chat ID/);
});

test('a chosen chat becomes the project chat and is never silently replaced', async t => {
  const { dir } = setup(t);
  const store = path.join(dir, 'store');
  const calls = [];
  const answer = id => [{ type: 'thread.started', thread_id: id }, { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }].map(e => JSON.stringify(e)).join('\n');
  const send = id => args => { calls.push(args); return { answer: answer(id) }; };
  await projectChat(dir, false, send(a), store, 'codex');
  await projectChat(dir, false, send(b), store, 'codex', b);
  await projectChat(dir, false, send(b), store, 'codex');
  const lost = await projectChat(dir, false, args => {
    calls.push(args);
    return { answer: '', failure: 'exit 1', diagnostics: 'no rollout found for thread id ' + c };
  }, store, 'codex', c);
  assert.ok(lost.failure);
  assert.deepEqual(calls, [['resume', '--last'], ['resume', b], ['resume', b], ['resume', c]]);
});

test('both commands start Codex when run from a shell', async t => {
  const { dir } = setup(t);
  const { spawnSync } = require('node:child_process');
  const env = { ...process.env, CODEX_BIN: path.join(dir, 'no-codex-here'), NEON_BRIDGE_HOME: path.join(dir, 'home') };
  for (const args of [['codex-chats.js', 'projects'], ['consult.js', '--project', dir, '--chat', a, 'codex', 'hi']]) {
    const [script, ...rest] = args;
    const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'bridge', script), ...rest], { env, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /^Could not start Codex/);
  }
});
