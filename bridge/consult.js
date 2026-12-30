#!/usr/bin/env node
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { HOME } = require('./config');
const { projectFolder, projectChat, parseCodex } = require('./project');

const TARGETS = {
  claude: ['claude'], codex: ['codex'], neon: ['neon'],
  both: ['claude', 'neon'], 'codex+neon': ['codex', 'neon'],
};
const LABELS = { claude: 'Claude Code', codex: 'Codex', neon: 'Gemini Neon' };
// Claude Code's shell tool stops after 10 minutes, so finish first and keep partial answers.
const TIMEOUT = process.env.CLAUDECODE ? 540000 : 720000;

function codexBin() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const found = [path.join(os.homedir(), '.local', 'bin', name)];
  if (process.platform === 'darwin') found.push('/Applications/Codex.app/Contents/Resources/codex');
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    // The desktop app keeps its CLI in a folder that is renamed on every update.
    const root = path.join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    try {
      found.push(...fs.readdirSync(root).map(dir => path.join(root, dir, name)).filter(f => fs.existsSync(f))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs));
    } catch {}
  }
  return found.find(f => fs.existsSync(f)) || 'codex';
}

function codexCommand(project) {
  // MCP servers, apps, plugins and hooks run outside the sandbox, so leave them all out.
  const args = ['exec', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--json',
    '--sandbox', 'read-only', '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks',
    '-c', 'approval_policy="never"', '-c', 'web_search="disabled"'];
  // Without a Windows sandbox, Codex refuses even read commands. This one needs no admin setup.
  if (process.platform === 'win32') args.push('-c', 'windows.sandbox="unelevated"');
  if (!project) args.push('--ephemeral', '--disable', 'shell_tool', '--disable', 'unified_exec');
  return [codexBin(), args];
}

function command(target, project) {
  if (target === 'neon') {
    return [process.execPath, [path.join(__dirname, 'neon.js'), 'ask', '--fresh', '--model', 'Neon']];
  }
  if (target === 'codex') return codexCommand(project);
  const local = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  const exe = process.env.CLAUDE_BIN || (fs.existsSync(local) ? local : 'claude');
  if (project) {
    return [exe, ['-p', '--safe-mode', '--restricted', '--strict-mcp-config',
      '--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk', '--output-format', 'json']];
  }
  return [exe, ['-p', '--safe-mode', '--tools', '', '--strict-mcp-config', '--no-session-persistence']];
}

async function ask(target, prompt, project, fresh) {
  const [exe, args] = command(target, project);
  let cwd = project;
  if (target === 'codex' && !project) {
    // An empty folder keeps the caller's AGENTS.md and files out of one-shot questions.
    cwd = path.join(HOME, 'codex-empty');
    fs.mkdirSync(cwd, { recursive: true });
  }
  const send = extra => execute(target, prompt, exe, args.concat(extra), cwd);
  if (project) return projectChat(project, fresh, send, undefined, target);
  const result = await send([]);
  return target === 'codex' ? readCodex(result) : result;
}

function readCodex(result) {
  const { text, error } = parseCodex(result.answer);
  return { ...result, answer: text, failure: error || result.failure || (text ? null : 'Empty reply') };
}

function execute(target, prompt, exe, args, cwd) {
  return new Promise(resolve => {
    const child = execFile(exe, args, {
      cwd, windowsHide: true, timeout: TIMEOUT, maxBuffer: 16 * 1024 * 1024,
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
    if (target === 'neon') throw new Error('Project sessions require claude, codex, both or codex+neon');
  }
  if (!Object.keys(TARGETS).includes(target)) {
    throw new Error('Usage: node consult.js [--project DIR [--new]] claude|codex|neon|both|codex+neon [prompt] (or pipe UTF-8 text)');
  }
  let prompt = words.join(' ');
  if (!words.length && !input.isTTY) {
    input.setEncoding('utf8');
    for await (const chunk of input) prompt += chunk;
  }
  if (!prompt.trim()) throw new Error('Empty prompt');
  return Promise.all(TARGETS[target].map(async t => {
    try {
      return await run(t, prompt, t === 'neon' ? undefined : project, fresh);
    } catch (error) {
      return { target: t, answer: '', failure: error.message };
    }
  }));
}

if (require.main === module) {
  main(process.argv.slice(2)).then(results => {
    for (const { target, answer, diagnostics, failure } of results) {
      console.log('## ' + LABELS[target] + (failure ? ' (incomplete)' : ''));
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
