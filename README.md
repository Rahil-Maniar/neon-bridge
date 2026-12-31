# neon-bridge

Use **Gemini 4 Neon** as a second assistant inside [Claude Code](https://code.claude.com), or from any terminal, through **your own Gemini subscription**. It needs no API key and no API billing.

Claude gets a `gemini-neon` skill. It can ask Neon for second opinions, hold multi-turn discussions, send attachments, or let Neon investigate a folder on its own in a read-only **agent mode**.

It also gets a `gemini-image` skill: ask Claude for an image, pick one of the prompt options it drafts, and Gemini makes the image, which is saved to a folder you choose. Ask for changes and Gemini edits the same image.

Claude can also [talk to **Codex**](#asking-codex-from-claude-code), alone or together with Neon, and Codex can [talk to Claude and Neon](#codex-integration).

> **Unofficial.** This project is not affiliated with, endorsed by, or supported by Google or Anthropic. It automates the Gemini **web app** in a browser on your machine, which may conflict with Google's Terms of Service. Google can change or block this at any time, and automated use could put your account at risk. Use it at your own risk, for personal, low-volume use.

## How it works

```
Claude Code ──skill──▶ neon.js (CLI) ──HTTP, localhost only──▶ daemon ──CDP──▶ minimized Chrome
                                                                                 └─ dedicated profile, signed in to
                                                                                    your Google account → gemini.google.com
```

- A small daemon keeps a **minimized Chrome window** running with a **dedicated profile** that only this tool uses. It doesn't touch your normal browser or its cookies. The window may flash briefly when the daemon starts. Linux machines without a display run headless; set `NEON_HEADLESS=1` (or `"headless": true` in `config.json`) to force it elsewhere, though Gemini has answered headless requests with an error in testing.
- For each request it selects the model in Gemini's picker (Neon by default), types the prompt, waits for the full reply, and converts it back to **markdown**.
- The daemon starts on demand and stops after 45 minutes idle.

## Features

| | |
|---|---|
| **One-shot questions** | `neon.js ask "..."` |
| **Multi-turn sessions** | Inside Claude Code, each Claude session gets its own Gemini chat, so follow-ups continue where Neon left off (`--fresh` for a new one). `-s NAME` keeps a separate named thread |
| **Attachments** | `-a file` uploads code, PDFs, images, videos and so on. Prompts over 20k characters are sent as a file automatically |
| **Generated images and videos** | When Gemini makes an image or video, it is saved at full size (`--out DIR`, or a new folder in the bridge home) and the file paths are listed after the answer |
| **Share the conversation** | `--with-chat` attaches the current Claude Code chat: what you and Claude said, with tool output left out, secrets redacted and the oldest turns dropped past a size limit. The skill asks you before every request whether to include it. `--chat-preview` shows what would be sent. Sharing again into the same Gemini chat sends only the new turns |
| **Agent mode** | `--agent DIR`: Neon can `LIST` / `READ` / `GREP` / `FIND` / `DEFS` (symbol definitions) and use read-only `GIT` (diff, log, show, blame, …) in that folder. Secret-like files (`.env`, keys, credentials, `.ssh`, …) are always blocked |
| **Run checks** | `--allow-run "npm test"`: Neon may also run that command (plus extra args) to check its ideas. Off by default; only the prefixes you allow |
| **Patches** | `--patch`: Neon proposes changes as a unified diff. It is checked with `git apply --check`, saved to a file, never applied, and sent back to Neon if it doesn't apply |
| **History** | Chats are saved to your Gemini history. Use `--temp` for a temporary chat (Neon may not reply in temporary chats) |
| **Other models** | `--model Hydrogen` (or `Carbon` if your plan includes it) |
| **Parallel** | Separate sessions can run at the same time |

## Requirements

- A Google account with a **Gemini plan that includes the model you want**. Neon currently needs Google AI Pro or Ultra.
- **Google Chrome** (Microsoft Edge or Chromium also work), on Windows, macOS or Linux
- **Node.js 18+** and npm
- Claude Code, if you want the skill. The CLI also works on its own.

## Install

### As a Claude Code plugin (recommended)

In Claude Code:
```
/plugin marketplace add Rahil-Maniar/neon-bridge
/plugin install neon-bridge@neon-bridge
```

Then run setup once in a terminal. It opens a browser window for you to sign in to Google. The plugin is installed under `~/.claude/plugins/cache/neon-bridge/neon-bridge/<version>/`. You can also simply ask Claude: *"run the neon-bridge setup"*. It will give you the exact command.
```
node ~/.claude/plugins/cache/neon-bridge/neon-bridge/<version>/bridge/neon.js setup
```

### Standalone (CLI only)
```
git clone https://github.com/Rahil-Maniar/neon-bridge
cd neon-bridge
npm install
node bridge/neon.js setup
```

**Setup** installs `playwright-core` if it's needed (it does not download a browser) and opens Chrome with the dedicated profile. You sign in, check that Gemini loads, and close the window. Setup then verifies that the model is selectable.

## Codex integration

Run `node codex/install.js` from this checkout to install or refresh the `$consult-models` skill under `CODEX_HOME/skills` (default `~/.codex/skills`). Open a new Codex chat and try "Ask Claude and Neon to compare two approaches to caching." Codex can also ask either one individually.

```sh
node bridge/consult.js both "When should I use a queue?"
node bridge/consult.js claude "Review this idea..."
node bridge/consult.js neon "Explain this tradeoff..."
```

The examples above start fresh. The command accepts UTF-8 stdin when the prompt argument is omitted. Both providers receive the same prompt independently through your accounts. No conversation transcript or project files are attached automatically. Normal account usage limits and Gemini history apply. A failed or incomplete reply sets a nonzero exit code while preserving the other answer.

Neon uses the existing browser setup. Claude requires a signed-in Claude Code CLI with `--safe-mode` support. Run `claude auth login` if needed. The bridge checks `CLAUDE_BIN`, then `~/.local/bin`, then PATH. Ordinary consultations disable Claude tools.

### Working with Claude on a project

Ask Codex to **"Work with Claude on this project and review the retry logic."** Codex uses the active project root unless you specify another folder. Claude can read and search files using its restricted Read, Glob and Grep tools. Codex handles edits. Claude Code can send the contents of files it reads to Anthropic and stores its normal chat history. Use a project folder appropriate for that access.

```sh
node bridge/consult.js --project . claude "Check how requests are retried"
node bridge/consult.js --project . claude "Which test would cover that edge case?"
node bridge/consult.js --project . --new claude "Start a separate review"
```

On first use, Claude Code continues the latest chat for that directory or starts one if none exists. The bridge saves its ID under `NEON_BRIDGE_HOME/claude-projects` using a hash of the resolved folder path. It reuses that ID even if you start other Claude chats. A missing session starts a replacement. Use `--new` to change the saved conversation without deleting the old one. Different folders have independent IDs. Only one bridge request per folder can run at a time.

With `both`, Neon receives the prompt only. In consensus mode, the optional `project` field on each round enables Claude project access. Neon receives the discussion brief including any summaries you choose to share.

### Consensus mode in Codex

Try **"Consensus mode with Claude and Neon. How should we handle retries?"** This applies to the current question only. "Ask both" still requests one independent answer from each provider.

Codex proposes a decision, gathers critiques, and shares a summary of each position with both reviewers. Claude and Neon then vote on the same revised wording. Codex evaluates their reasons and decides whether to endorse it too. If needed, Codex runs one more round. Expect two or three requests per provider for a completed discussion. A missing reply, a split vote or unresolved objections means there is no consensus.

Project discussions reuse the Claude session. Other calls start fresh. The discussion shares the question, Codex proposal and relevant summaries across providers. Normal provider history and bridge logs still apply. The active Codex chat coordinates the rounds using `scripts/discuss.js`. It keeps no additional transcript on disk.

## Asking Codex from Claude Code

The `gemini-neon` skill also works in the other direction. In Claude Code, try:
- *"Ask Codex what it thinks of this approach."*
- *"Work with Codex on this project and review the retry logic."*
- *"Consensus mode with Codex and Neon. How should we handle retries?"*

```sh
node bridge/consult.js codex "Review this idea..."
node bridge/consult.js codex+neon "When should I use a queue?"
node bridge/consult.js --project . codex "Check how requests are retried"
node bridge/consult.js --project . --new codex "Start a separate review"
```

Claude can also browse your Codex projects. Ask *"Show my Codex projects"* or *"What did I work on in the last Codex chat for this project?"*

```sh
node bridge/codex-chats.js projects          # folders with Codex chats
node bridge/codex-chats.js list .            # chats in one project
node bridge/codex-chats.js read ID           # what you and Codex said
node bridge/consult.js --project . --chat ID codex "Pick up where we left off"
```

Browsing reads local records through Codex's own app server and changes nothing. Tool output is left out and secret-looking values are redacted, though not every secret is recognized. Whatever Claude reads goes to Anthropic. Continuing a chat you started in the Codex app leaves it read-only with approvals off, so check its permissions when you return to it. Regular ChatGPT chats are not covered.

This needs a signed-in Codex CLI. The bridge checks `CODEX_BIN`, then `~/.local/bin`, then the CLI bundled with the Codex desktop app, then PATH. It was tested with Codex CLI 0.180 on Windows. An npm install on Windows needs `CODEX_BIN` set to the real `codex.exe`.

One-shot questions run without a shell in an empty folder and are not saved. Project requests continue the latest Codex chat for that folder, or start one, and then stay on that chat. Its ID is kept under `NEON_BRIDGE_HOME/codex-projects`, and `--new` replaces it.

Codex always runs in its read-only sandbox, without web search and without your Codex `config.toml`, MCP servers, apps, plugins or hooks. This means a model set in `config.toml` is not used. The sandbox blocks writes, but Codex can still read files outside the project folder, and what it reads is sent to OpenAI.

In consensus mode Claude chairs the same rounds described above, with Codex and Neon voting. `discuss.js` takes `"chair": "claude"` in each round's brief for this. An optional `project` field gives Codex, not Neon, access to its project chat.

## Usage

In Claude Code, just ask:
- *"Ask Neon what it thinks of this migration plan."*
- *"Get a second opinion from Gemini on why this test is flaky."*
- *"Have Neon review the `src/auth` folder for bugs."* (agent mode)

From a terminal:
```
node bridge/neon.js ask "Explain the tradeoffs of optimistic vs pessimistic locking"
node bridge/neon.js ask -s design "Here's my plan: ..."  &&  node bridge/neon.js ask -s design "What would you cut?"
node bridge/neon.js ask -a report.pdf "Summarize the risks in this report"
node bridge/neon.js ask --out ./art "Generate an image of a lighthouse in a storm"
node bridge/neon.js ask --chat-preview "x"     # see what --with-chat would share from the current Claude Code chat
node bridge/neon.js ask --agent ./my-repo "Find the most likely cause of the race condition in the job queue"
node bridge/neon.js ask --agent ./my-repo --allow-run "npm test" --patch "Fix the failing date parser test"
node bridge/neon.js result ID     # collect an earlier answer (e.g. after an interrupted run); waits if still running
node bridge/neon.js doctor | results | sessions | end NAME | status | stop [--force]
```
Exit codes: `0` ok, `2` not set up or signed out, `3` model not available, `4` timed out or partial answer, `1` other.

## Configuration

Environment variables, or `config.json` in the bridge home:

| Env var | config.json | Default |
|---|---|---|
| `NEON_BRIDGE_HOME` | — | `~/.neon-bridge` (profile, logs, sessions, temp files) |
| `NEON_BROWSER` | `browserPath` | auto-detected Chrome, then Edge, then Chromium |
| `NEON_MODEL` | `model` | `Neon` |
| `NEON_CDP_PORT` / `NEON_API_PORT` | `cdpPort` / `apiPort` | `9333` / `9334` |
| `NEON_IDLE_MINUTES` | `idleMinutes` | `45` |

## Privacy and security

- **Your Google session lives in `~/.neon-bridge/profile`.** Treat that folder like a password: never share or commit it. `.gitignore` excludes it if it ends up inside the repo.
- Everything you send goes to Google under your account, **even temporary chats**. By default the skill tells Claude never to send login secrets, and to ask before sending sensitive third-party material. If you're comfortable sharing more, say so in your `CLAUDE.md`, for example: *"Sharing project material with Neon is pre-approved."*
- `--with-chat` sends your conversation with Claude, minus tool output and with secret-looking values redacted. Redaction catches common key and token formats, not everything, so it stays opt-in and the skill asks you each time.
- The daemon and the browser's debugging port listen on **127.0.0.1 only**. Note that any program running as you on the same machine could still talk to them.
- Agent mode is read-only and confined to the folder you pass it, unless you add `--allow-run`. Allowed commands run in that folder with your permissions, and running a project's tests executes its code, so allow only specific commands (`npm test`, not `npm`) on projects you trust. Patches are only ever checked, never applied.
- Tests: `npm test` covers the agent tools, conversation sharing, the daemon's answer store and the CLI flow (against a fake daemon). They need no browser or Google account, and run on Windows, macOS and Linux for every pull request. The parts that drive the Gemini page itself are only checked live.

## Troubleshooting

- **"Not set up" or "signed out":** run `setup` again.
- **Model not available:** check that your plan includes it (open gemini.google.com and look at the model picker), then run `doctor`.
- **It breaks after a Gemini redesign:** the page selectors are in the `SEL` object in `bridge/server.js`. `node bridge/server.js --show` runs the daemon with a visible window, and `bridge/dev/inspect.js` dumps the page's controls. PRs welcome.
- **Hangs:** if Gemini has not started replying after 90s, the bridge sends the prompt once more on a fresh page while still watching the original, and uses whichever answers first (`--stall SEC`, `0` = off). The daemon is shared by everything on your machine that uses neon-bridge, so `stop` refuses while requests are running; `stop --force` stops it anyway. An interrupted request can still be collected with `result ID`. Logs are in `~/.neon-bridge/daemon.log`.

## License

MIT, see [LICENSE](LICENSE). "Gemini" is a trademark of Google LLC and "Claude" is a trademark of Anthropic; both are used here only to describe compatibility.
