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
