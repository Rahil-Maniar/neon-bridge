#!/usr/bin/env node
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function command(target) {
  if (target === 'neon') {
    return [process.execPath, [path.join(__dirname, 'neon.js'), 'ask', '--fresh', '--model', 'Neon']];
  }
  const local = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  const exe = process.env.CLAUDE_BIN || (fs.existsSync(local) ? local : 'claude');
  return [exe, ['-p', '--safe-mode', '--tools', '', '--strict-mcp-config', '--no-session-persistence']];
}

function ask(target, prompt) {
  const [exe, args] = command(target);
  return new Promise(resolve => {
    const child = execFile(exe, args, {
      windowsHide: true, timeout: 720000, maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const answer = stdout.trim();
      const failure = error ? (error.killed ? 'Timed out' : error.message.split(String.fromCharCode(10))[0]) : !answer ? 'Empty reply' : null;
      resolve({ target, answer, diagnostics: stderr.trim(), failure });
    });
    // An early CLI exit can close the pipe before the prompt is written.
    child.stdin?.on('error', () => {});
    child.stdin?.end(prompt);
  });
}

async function main([target, ...words], input = process.stdin, run = ask) {
  if (!['claude', 'neon', 'both'].includes(target)) {
    throw new Error('Usage: node consult.js claude|neon|both [prompt] (or pipe UTF-8 text)');
  }
  let prompt = words.join(' ');
  if (!words.length && !input.isTTY) {
    input.setEncoding('utf8');
    for await (const chunk of input) prompt += chunk;
  }
  if (!prompt.trim()) throw new Error('Empty prompt');
  const targets = target === 'both' ? ['claude', 'neon'] : [target];
  return Promise.all(targets.map(t => run(t, prompt)));
}

if (require.main === module) {
  main(process.argv.slice(2)).then(results => {
    for (const { target, answer, diagnostics, failure } of results) {
      console.log('## ' + (target === 'claude' ? 'Claude Code' : 'Gemini Neon') + (failure ? ' (incomplete)' : ''));
      if (answer) console.log(answer);
      if (diagnostics) console.error(target + ': ' + diagnostics);
      if (failure) {
        console.error(target + ': ' + failure);
        process.exitCode = 1;
      }
    }
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { main, command };
