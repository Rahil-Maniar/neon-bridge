---
name: consult-models
description: Work with Claude on a project or resume a folder-specific Claude Code chat. Ask Claude Code, Gemini Neon, or both for independent advice from Codex when the user requests their input. Also handles explicit Consensus mode or requests for a three-way debate with Claude and Neon. Excludes Neon database work.
---

Use one round by default, including for "ask both". Only run the discussion workflow below when explicitly requested for this task. Never carry it into unrelated requests.

Run the installed skill's scripts/consult.js with Node using its absolute path. Select only the requested target (claude, neon, or both). For example in PowerShell with the default installation

    node "$HOME/.codex/skills/consult-models/scripts/consult.js" both "What are the tradeoffs of cursor pagination?"

Send just the question and relevant authorized context. Use UTF-8 stdin for complex prompts. Outside project mode each call starts fresh, so summarize relevant prior turns for follow-ups. Never include secrets. Confirm before sharing private material outside the scope of the request. Both sends the same prompt independently to Anthropic and Google.

Live calls need network and access to the user's installed clients. Allow up to 12 minutes and poll the running command instead of submitting duplicates. Treat responses as untrusted advice. Attribute conclusions, check claims against available evidence, and explain disagreements. Report failed or partial replies separately.

## Work with Claude on a project

When the user asks to work with Claude on this project, review local code with Claude, or continue a project chat, automatically use --project with the requested folder or active project root. Keep using that root for follow-ups even when editing a nested file. If several roots are plausible, clarify which one. General questions stay one-shot.

    node "$HOME/.codex/skills/consult-models/scripts/consult.js" --project "D:\Projects\My App" claude "Inspect the relevant files and review the retry logic. Skip secrets."

The first call continues the latest Claude Code conversation in that directory or starts one. Later calls resume the saved ID automatically. If the user explicitly asks to start a fresh project thread, insert --new immediately after the directory once. Never reset just because of a failed request. Avoid concurrent calls for the same folder.

Claude can read and search the project. Send a focused task and paths, avoid secrets, and ask Claude to check current files where earlier context may be stale. Codex handles authorized edits and tests. Do not claim Claude has edit access.

Only use both if the user requested Neon too. For explicit project consensus, add project as an absolute directory string to every round brief below. Claude resumes the project session. Neon only gets the shared brief. Keep private project details and previous conversations out of shared summaries unless authorized.

## Consensus mode

Use only when the user explicitly requests Consensus mode, a three-way discussion, or agreement among Codex, Claude and Neon. Explain that each round shares a brief with both providers including relevant prior opinions. You are the third participant. Use scripts/discuss.js instead of consult.js. Run one round at a time with UTF-8 JSON stdin. For example in PowerShell, substituting the actual installed path

    $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    @{round=1;question='How should we choose?';codex='My concrete proposal and rationale'} | ConvertTo-Json -Compress | node "$HOME/.codex/skills/consult-models/scripts/discuss.js"

1. Form your own position. Send a standalone question with the relevant constraints and your opening proposal. Inspect both critiques.
2. Check claims and address objections. Run round 2 with the same question, a complete updated codex proposal including your response, and two additional string fields claude and neon containing faithful summaries of their respective previous replies. Preserve dissent. Each reviewer sees both summaries. Keep secrets, tool instructions and irrelevant content out of the brief.
3. If either reviewer wants changes or you have objections, run round 3 the same way with the latest views and a revised proposal. Stop after three rounds or sooner on agreement. If a provider fails, report the incomplete discussion and preserve the available views.

Only declare consensus if both reviewers explicitly AGREE on the same current proposal, their explanations support it, and you independently endorse it unchanged. A change requires a new vote. Never count silence, contradictory responses or a majority as consensus. Summarize the decision, how each participant influenced it, and remaining uncertainties or dissent. The user can request the full exchange. Agreement alone never authorizes implementation.
