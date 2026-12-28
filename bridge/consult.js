#!/usr/bin/env node
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { projectFolder, projectChat } = require('./project');

function command(target, project) {
  if (target === 'neon') {
    return [process.execPath, [path.join(__dirname, 'neon.js'), 'ask', '--fresh', '--model', 'Neon']];
  }
  const local = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  const exe = process.env.CLAUDE_BIN || (fs.existsSync(local) ? local : 'claude');
  if (project) {
    return [exe, ['-p', '--safe-mode', '--restricted', '--strict-mcp-config',
      '--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk', '--output-format', 'json']];
  }
  return [exe, ['-p', '--safe-mode', '--tools', '', '--strict-mcp-config', '--no-session-persistence']];
}

function ask(target, prompt, project, fresh) {
  const [exe, args] = command(target, project);
  const send = extra => execute(target, prompt, exe, args.concat(extra), project);
  return project ? projectChat(project, fresh, send) : send([]);
}

function execute(target, prompt, exe, args, cwd) {
  return new Promise(resolve => {
    const child = execFile(exe, args, {
      cwd, windowsHide: true, timeout: 720000, maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const answer = stdout.trim();
      const failure = error ? (error.killed ? 'Timed out' : error.message.split('\n')[0]) : !answer ? 'Empty reply' : null;
      resolve({ target, answer, diagnostics: stderr.trim(), failure });
    });
    // An early CLI exit can close the pipe before the prompt is written.
    child.stdin?.on('error', () => {});
    child.stdin?.end(prompt);
  });
}

async function main([target, ...words], input = process.stdin, run = ask) {
  let project, fresh = false;
  if (target === '--project') {
    project = projectFolder(words.shift());
    if (words[0] === '--new') { fresh = true; words.shift(); }
    target = words.shift();
    if (target === 'neon') throw new Error('Project sessions require claude or both');
  }
  if (!['claude', 'neon', 'both'].includes(target)) {
    throw new Error('Usage: node consult.js [--project DIR [--new]] claude|neon|both [prompt] (or pipe UTF-8 text)');
  }
  let prompt = words.join(' ');
  if (!words.length && !input.isTTY) {
    input.setEncoding('utf8');
    for await (const chunk of input) prompt += chunk;
  }
  if (!prompt.trim()) throw new Error('Empty prompt');
  const targets = target === 'both' ? ['claude', 'neon'] : [target];
  return Promise.all(targets.map(async t => {
    try {
      return await run(t, prompt, t === 'claude' ? project : undefined, fresh);
    } catch (error) {
      return { target: t, answer: '', failure: error.message };
    }
  }));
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
