---
name: gemini-image
description: Generate or edit images with Gemini (Nano Banana, through the user's own Gemini subscription via neon-bridge). Drafts a few prompt options for the user to pick from, then generates, saves and shows the images, and refines them on request. Use when the user asks Claude to make, draw, generate, create or edit an image, picture, illustration, logo, icon, poster, thumbnail or mock-up, or mentions Nano Banana.
---

# Gemini images (via neon-bridge)

`${CLAUDE_PLUGIN_ROOT}/bridge/neon.js` drives the Gemini web app in a minimized browser signed in to the user's Google account. When Gemini makes an image, the bridge saves it and lists the file. This skill wraps that in a pick-a-prompt flow.

If a call exits with code 2 (not set up, or signed out), the user runs this once in their own terminal, because it opens a browser for Google sign-in:
```
node "${CLAUDE_PLUGIN_ROOT}/bridge/neon.js" setup
```

## The flow

1. **Understand the request.** Ask at most one short question, and only if something that changes the image is missing (what it's for, the size or shape, text that must appear). Otherwise carry on.
2. **Draft three prompt options.** Each is a complete, self-contained prompt that differs in a meaningful way: style, composition, mood or level of detail, not just wording. Give each a two-to-four-word name. Write prompts in plain descriptive sentences: subject, setting, style, lighting, camera or framing, colours, and any exact text in quotes.
3. **Let the user choose.** Use the AskUserQuestion tool when it's available (otherwise ask in chat and wait): one option per prompt, with the full prompt in the option's preview. The user can pick one, or answer "Other" to combine, change or replace them. Generate several only if they ask, because each one uses their daily image quota.
4. **Generate.** Run one request per chosen prompt, in the foreground, and wait for it (see below).
5. **Show the result.** Open each saved image with the Read tool to check it matches the prompt, then give the user the file path and a one-line description of what you saw. If it misses the brief (wrong text, missing subject), say so plainly.
6. **Refine.** For changes ("make the sky darker", "remove the text"), send the edit in the same Gemini chat with `-s NAME`, so Gemini edits the image it made instead of starting over.

## Commands

```
node "${CLAUDE_PLUGIN_ROOT}/bridge/neon.js" ask -s img-NAME --out "DIR" --timeout 540 "Generate an image: PROMPT"
node "${CLAUDE_PLUGIN_ROOT}/bridge/neon.js" ask -s img-NAME --out "DIR" --timeout 540 "Edit the last image: CHANGE"
node "${CLAUDE_PLUGIN_ROOT}/bridge/neon.js" ask -s img-NAME --out "DIR" -a photo.jpg --timeout 540 "Using the attached image as a reference, generate: PROMPT"
node "${CLAUDE_PLUGIN_ROOT}/bridge/neon.js" end img-NAME
```

- Start every prompt with "Generate an image:" (or "Edit the last image:"), so Gemini makes a picture instead of describing one.
- Use a new `-s img-NAME` for each image idea and reuse it for that idea's edits. End sessions you're done with.
- `--out DIR`: save where the user wants the images. If they didn't say, use a folder in their working directory such as `./images`, but never inside a repository they might publish unless they asked for that. Without `--out`, the bridge picks a new folder in its home and prints the path.
- Saved files are listed after the answer under **Generated files**, and on stderr. With `--json` they are in `media: [{type, file, bytes}]`.
- Gemini picks the image model itself. Don't tell the user which model made an image unless Gemini's reply says so.

## Running a request

- Run it in the foreground with the shell tool's maximum timeout (600000 ms) and `--timeout 540`. An image takes about 1 to 3 minutes. Don't end your turn with a request still running.
- Every request prints `request <ID>` on stderr. If a run is interrupted, collect it with `neon.js result <ID>` instead of generating again, because that would use more quota.
- Exit codes: 0 ok, 2 not set up or signed out, 3 model not available, 4 timed out or partial answer, 1 other.
- An answer with no **Generated files** means Gemini replied in text only: read its reply, which often explains a refusal or asks a question, and tell the user.
- The warning "full-size download failed; saved the on-screen copy" means the file is the copy shown on the page, which can be smaller than full size. Tell the user.

## Sharing

- Send only the prompt and any reference images the user gave. Don't attach this conversation (`--with-chat`) unless the user asks.
- Everything goes to Google under the user's account. Don't send photos of other people, or other people's material, without the user confirming they may.
- Gemini adds a SynthID watermark to its images.
