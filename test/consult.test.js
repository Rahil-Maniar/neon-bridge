const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { main, command } = require('../bridge/consult');

test('both receives identical literal input and retains a successful answer on partial failure', async () => {
  const prompt = '--agent .\n$(echo hello) & "quotes"';
  const result = await main(['both'], Readable.from([prompt]), async (target, text) => {
    assert.equal(text, prompt);
    return target === 'claude' ? { failure: 'offline' } : { answer: 'ok' };
  });
  assert.deepEqual(result, [{ failure: 'offline' }, { answer: 'ok' }]);
});

test('single target and argument input', async () => {
  for (const target of ['claude', 'neon']) {
    assert.deepEqual(await main([target, 'hello', 'world'], null, (t, p) => [t, p]), [[target, 'hello world']]);
  }
});

test('reject invalid requests before consulting anyone', async () => {
  await assert.rejects(main(['other']), /Usage/);
  await assert.rejects(main(['both', ' ']), /Empty/);
});

test('fresh requests with Claude tools disabled', () => {
  const args = command('claude')[1];
  assert.ok(args.includes('--safe-mode'));
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.ok(command('neon')[1].includes('--fresh'));
});

const { discuss, vote } = require('../bridge/discuss');
const opening = { round: 1, question: 'Which?', codex: 'Choose A' };
const review = { ...opening, round: 2, claude: 'Consider B', neon: 'Prefer C' };
const simulate = (second = 'AGREE', failure = null) => async ([target, prompt]) => {
  assert.equal(target, 'both');
  return [
    { target: 'claude', answer: 'VOTE: AGREE' },
    { target: 'neon', answer: 'VOTE: ' + second, failure },
  ];
};

test('no early consensus, and both reviewers receive all three positions', async () => {
  assert.equal((await discuss(opening, simulate())).status, 'continue');
  const result = await discuss(review, async args => {
    const data = JSON.parse(args[1].split('\n').at(-1));
    assert.deepEqual(data.previousViews, { claude: review.claude, neon: review.neon });
    assert.equal(data.codexProposal, review.codex);
    return simulate()(args);
  });
  assert.equal(result.status, 'awaiting Codex review');
});

test('dissent, ambiguity and failed replies cannot establish consensus', async () => {
  assert.equal((await discuss(review, simulate('REVISE'))).status, 'continue');
  assert.equal((await discuss({ ...review, round: 3 }, simulate('REVISE'))).status, 'no consensus');
  assert.equal((await discuss(review, simulate('AGREE', 'timeout'))).status, 'incomplete');
  for (const text of ['AGREE', 'VOTE: AGREE if fixed', 'VOTE: REVISE\nVOTE: AGREE', 'VOTE: AGREE\nBut...']) {
    assert.equal(vote(text), 'unclear');
  }
});

test('invalid briefs fail before contacting providers', async () => {
  for (const brief of [{ ...review, round: 4 }, { ...opening, round: 2 }, { ...review, question: 'a'.repeat(20000) }]) {
    await assert.rejects(discuss(brief, simulate()), /round|Missing|Shorten/);
  }
});

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { projectFolder, projectChat } = require('../bridge/project');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project chat '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = path.join(dir, 'store');
  const chat = (send, fresh = false, folder = dir) => projectChat(folder, fresh, send, store);
  return { dir, chat };
}

const success = id => ({ answer: JSON.stringify({ result: 'hello', session_id: id }) });

test('first visit continues, subsequent visits pin a different session per folder', async t => {
  const { dir, chat } = fixture(t);
  const a = randomUUID(), b = randomUUID();
  const other = fs.mkdtempSync(path.join(dir, 'another'));
  const check = (args, id) => actual => {
    assert.deepEqual(actual, args);
    return success(id);
  };
  assert.equal((await chat(check(['--continue'], a))).answer, 'hello');
  await chat(check(['--continue'], b), false, other);
  await chat(check(['--resume', a], a));
  await chat(check(['--resume', b], b), false, other);
  const c = randomUUID();
  await chat(check([], c), true);
  await chat(check(['--resume', c], c));
});

test('a missing session is replaced once while other errors leave the pin intact', async t => {
  const { chat } = fixture(t);
  const a = randomUUID(), b = randomUUID();
  await chat(() => success(a));
  for (const failure of [{ failure: 'timeout', answer: '' }, { answer: 'bad json' },
    { answer: JSON.stringify({ result: 'error', is_error: true, session_id: b }) }]) {
    let calls = 0;
    assert.ok((await chat(() => { calls++; return failure; })).failure);
    assert.equal(calls, 1);
  }
  const calls = [];
  await chat(args => {
    calls.push(args);
    return args.length ? { failure: 'exit 1', diagnostics: 'No conversation found with session ID: ' + a } : success(b);
  });
  assert.deepEqual(calls, [['--resume', a], []]);
  await chat(args => { assert.deepEqual(args, ['--resume', b]); return success(b); });
});

test('overlapping project requests fail safely and a thrown error releases the lock', async t => {
  const { chat } = fixture(t);
  await assert.rejects(chat(async () => {
    await assert.rejects(chat(() => success(randomUUID())), /busy/);
    throw new Error('interrupted');
  }), /interrupted/);
  assert.equal((await chat(() => success(randomUUID()))).answer, 'hello');
});

test('project reads only apply to Claude, including in consensus rounds', async t => {
  const { dir } = fixture(t);
  const folder = projectFolder(dir);
  const args = command('claude', folder)[1];
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.ok(args.includes('--restricted') && !args.includes('--no-session-persistence'));
  const results = await main(['--project', dir, 'both', 'hello'], null, (target, prompt, cwd) => ({ target, cwd }));
  assert.deepEqual(results, [{target: 'claude', cwd: folder}, {target: 'neon', cwd: undefined}]);
  await discuss({ ...opening, project: dir }, async argv => {
    assert.deepEqual(argv.slice(0, 3), ['--project', dir, 'both']);
    assert.ok(!argv[3].includes(path.basename(dir)));
    return simulate()(argv.slice(2));
  });
  await assert.rejects(main(['--project', dir, 'neon', 'hi']), /require claude/);
  await assert.rejects(main(['--project', __filename, 'claude', 'hi']), /Not a project/);
});

const { parseCodex } = require('../bridge/project');
const events = (id, text) => ({ answer: [
  { type: 'thread.started', thread_id: id },
  { type: 'item.completed', item: { type: 'agent_message', text: 'Checking...' } },
  { type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'noise' } },
  { type: 'item.completed', item: { type: 'agent_message', text } },
  { type: 'turn.completed' },
].map(e => JSON.stringify(e)).join('\n') });

test('Codex is always read-only and only gets a shell for project work', async t => {
  const { dir } = fixture(t);
  for (const project of [undefined, dir]) {
    const args = command('codex', project)[1];
    assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
    assert.ok(args.includes('--ignore-user-config'));
    assert.equal(args.includes('--ephemeral'), !project);
    assert.equal(args.includes('shell_tool'), !project);
  }
});

test('the last Codex message is the answer and failed turns are errors', () => {
  const id = randomUUID();
  assert.deepEqual(parseCodex(events(id, 'Final').answer), { session: id, text: 'Final', error: undefined });
  assert.equal(parseCodex('{"type":"turn.failed","error":{"message":"usage limit"}}').error, 'usage limit');
  assert.equal(parseCodex('not json').text, '');
});

test('Codex project chats are pinned per folder and replaced only when missing', async t => {
  const { dir } = fixture(t);
  const store = path.join(dir, 'store');
  const chat = (send, fresh = false) => projectChat(dir, fresh, send, store, 'codex');
  const a = randomUUID(), b = randomUUID();
  const calls = [];
  const first = await chat(args => { calls.push(args); return events(a, 'one'); });
  assert.equal(first.answer, 'one');
  const failed = await chat(args => {
    calls.push(args);
    return { ...events(b, 'partial'), answer: '{"type":"turn.failed","error":{"message":"usage limit"}}', failure: 'exit 1' };
  });
  assert.equal(failed.failure, 'usage limit');
  await chat(args => {
    calls.push(args);
    return args.length ? { answer: '', failure: 'exit 1', diagnostics: 'Error: no rollout found for thread id ' + a + ' (code -32600)' } : events(b, 'two');
  });
  await chat(args => { calls.push(args); return events(b, 'three'); });
  await chat(args => { calls.push(args); return events(randomUUID(), 'four'); }, true);
  assert.deepEqual(calls, [['resume', '--last'], ['resume', a], ['resume', a], [], ['resume', b], []]);
});

test('Codex gets the project and Neon only the prompt', async t => {
  const { dir } = fixture(t);
  const results = await main(['--project', dir, 'codex+neon', 'hello'], null, (target, prompt, cwd) => ({ target, cwd }));
  assert.deepEqual(results, [{ target: 'codex', cwd: projectFolder(dir) }, { target: 'neon', cwd: undefined }]);
});

test('Claude can chair a discussion with Codex and Neon', async () => {
  const brief = { chair: 'claude', round: 2, question: 'Which?', claude: 'Choose A', codex: 'Consider B', neon: 'Prefer C' };
  const reply = second => async ([target, prompt]) => {
    assert.equal(target, 'codex+neon');
    const data = JSON.parse(prompt.split('\n').at(-1));
    assert.equal(data.claudeProposal, 'Choose A');
    assert.deepEqual(data.previousViews, { codex: 'Consider B', neon: 'Prefer C' });
    return [{ target: 'codex', answer: 'VOTE: AGREE' }, { target: 'neon', answer: 'VOTE: ' + second }];
  };
  const agreed = await discuss(brief, reply('AGREE'));
  assert.equal(agreed.status, 'awaiting Claude review');
  assert.equal(agreed.proposal, 'Choose A');
  assert.equal((await discuss(brief, reply('REVISE'))).status, 'continue');
  await assert.rejects(discuss({ ...brief, chair: 'neon' }, reply('AGREE')), /chair/);
  await assert.rejects(discuss({ ...brief, claude: '' }, reply('AGREE')), /Missing claude/);
});
