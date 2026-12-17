# opencode-agy

Use Google's [Antigravity CLI](https://antigravity.google/docs/cli) (`agy`) as an OpenCode provider, with your own
Antigravity sign-in and plan.

OpenCode runs your installed `agy` through its official [Agent Client Protocol](https://antigravity.google/docs/ide/extensions/acp)
server, `agy acp`. That is the same integration Google documents for Zed, JetBrains, Android Studio and Xcode, and the
one t3code ships. The plugin never reads agy's credentials, never talks to Google itself, and never puts anything
between agy and Google.

## Install

1. Install Antigravity CLI 1.5.25 or later (`agy update`) and sign in once by running `agy` (or `agy acp --login`).
2. Add the plugin to your OpenCode config (`~/.config/opencode/opencode.json` or a project's `opencode.json`):

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["/path/to/opencode-agy"]
   }
   ```

3. Run `/connect` and choose **Antigravity CLI** (or `opencode auth login agy --method agy-login`). Like OpenCode's
   Claude Agent, this only records the choice; the login belongs to `agy`.
4. Pick an `agy/…` model. Variants are Antigravity's thinking levels (`agy/gemini-4-neon#high`, …).

The model list comes from your account, including Claude and GPT models when your plan has them.

## How it works

Each OpenCode session maps to one ACP session in an `agy acp` process that runs only while sessions are active and exits when idle (the next message restarts it and resumes via `session/resume`).

- **agy is the agent.** It keeps its own system prompt, its built-in tools, its slash commands and its model
  behaviour, exactly as in the terminal. Its tool calls (`read_file`, `run_command`, `edit_file`, …) show up in
  OpenCode as tool parts that agy ran itself.
- **OpenCode is the client.** It shows replies and thinking, keeps the history, and answers agy's permission prompts.
- **Your setup is shared, through agy's own mechanisms.**
  - Rules: agy reads `~/.gemini/GEMINI.md` or `~/.gemini/AGENTS.md`, and the workspace's `AGENTS.md`, `GEMINI.md`
    and `.agents/rules/`. Symlink your global OpenCode `AGENTS.md` to `~/.gemini/GEMINI.md` to use it in both tools.
  - Skills: agy loads `~/.agents/skills`, `~/.gemini/config/skills` and the workspace's `.agents/skills`. They appear
    as `/` commands and the model can use them on its own.
  - MCP servers: your enabled OpenCode MCP servers (local and remote) are handed to agy with each session through
    ACP's standard `mcpServers` parameter, the way Zed passes its servers. agy starts and calls them itself.
- **OpenCode's own tools reach agy over MCP, the way t3code gives agy its tools.** The plugin serves OpenCode's
  tools that agy has no equivalent for, such as `question` (OpenCode's question form) and `subagent` (OpenCode's
  subagents, on any model), plus tools from other OpenCode plugins. It serves them as an `opencode` MCP server on
  localhost, passed to agy in `mcpServers` with a per-process secret. agy decides when to call one. The call shows
  up in OpenCode as a normal tool call, and OpenCode runs it with its own permissions and UI. Then the result goes
  back to agy, and the same agy turn carries on.
  - Not offered: tools agy already has (`read`, `write`, `edit`, `glob`, `grep`, `shell`, `webfetch`, `websearch`,
    `skill`, todo), and Code Mode's `execute` (see [Terms of service](#terms-of-service)).
  - agy gives an MCP call 3 minutes. If OpenCode's tool takes longer, for example a question you haven't answered
    yet, agy is told the result will follow. It ends its turn, and the result arrives as the next prompt.
  - HTTP MCP servers need agy's per-session worker processes (`agy acp --process-per-session`, a documented flag),
    so each OpenCode session gets its own agy worker.
- **OpenCode answers agy's permission prompts.** When agy asks, for example before running a command or touching
  files outside the workspace, the plugin evaluates OpenCode's own permission rules (actions `shell`, `edit`, `read`,
  `webfetch` and `websearch`). Those rules prompt you when they say `ask`. Like every ACP client, agy's defaults let
  it read and edit files inside the workspace without asking. OpenCode's Plan agent switches agy to its plan mode.
- **Questions work like in any ACP chat.** When agy asks a multiple-choice question, it lists the options in its
  reply and ends the turn. The tool part shows as waiting, and your next message is the answer, so no tool call fails
  and nothing is resent.
- **History stays in OpenCode.** agy only receives input it hasn't seen. A normal turn sends just the new message, and
  OpenCode's per-request `<system-reminder>`s (Plan mode, for example) don't count as history changes. If
  the history changes under it (edit, undo, or a switch from another provider), agy starts a new session that gets the
  kept conversation once, inside a `<conversation-checkpoint>`, because agy can't rewind. A plugin or server
  restart resumes the same agy session with `session/resume`. Switching to another provider and back (or between agy
  models) keeps the same agy session: agy gets only the turns it missed, and recognises its own earlier replies by
  their content even when OpenCode drops their metadata for a different model.
- **Compaction runs in agy.** OpenCode's `/compact` runs agy's own `/compact` in the same agy session, so the
  conversation is not sent to a separate summary request and agy's prompt cache carries on. agy also compacts on its
  own before its context fills.
- **Titles come from agy.** agy already titles every conversation, so OpenCode reuses that title instead of spending
  a model request on one.
- **No double retries.** agy retries failed requests itself, so OpenCode's retry is off for this provider.

## Terms of service

Section 6 of the [Antigravity terms](https://antigravity.google/terms) (revised December 2026) and the
[FAQ](https://antigravity.google/docs/faq#can-i-use-third-party-software-such-as-claude-code-openclaw-or-opencode-with-my-antigravity-account)
draw the line this plugin follows.

**Prohibited:**
- using Antigravity credentials (such as OAuth tokens) directly in third-party software outside the official
  runtime;
- modifying or bypassing the runtime, or repurposing the Antigravity harness as a raw model proxy for an external
  agent loop or inference backend;
- sharing, pooling or reselling entitlements across users.

**Permitted:** running the unmodified harness through its supported interfaces. That includes wrapping it in a
third-party UI via ACP, calling it as a tool or subagent, headless use, and configuring it through custom agents, MCP
servers, skills, rules, hooks, plugins or supported prompt extensions.

How this plugin stays on the permitted side:

- It runs the user's own, unmodified `agy` through the documented `agy acp` server, and only uses documented flags
  (`acp`, `--process-per-session`) and capabilities agy advertises.
- It never reads agy's tokens, calls Google endpoints, spoofs user agents or disables telemetry. It identifies itself
  honestly as `opencode` (`clientInfo`).
- agy keeps its own harness: its system prompt, tools and agent loop. OpenCode's system prompt and Code Mode catalog
  are never sent. OpenCode's own tools only reach agy as an extra MCP server next to agy's built-in tools, the
  pattern t3code uses for its tools (Google DeepMind said t3code's `delegate_task` is permitted). agy chooses when
  to call them; OpenCode doesn't drive agy's loop.
- Code Mode's `execute` is never offered. Its catalog is part of OpenCode's harness, the thing Google's gateway
  rejects (see below), and rewording it to get past that check would be disguising OpenCode's harness.
- The only prompt addition is one sentence saying where the `opencode` tools run, sent through the
  `systemPrompt.append` extension that agy advertises in `initialize`.
- It's for one user on their own machine. There is no account rotation, no shared server, and no quota scraping.
  (Google asked t3code to remove usage-limit reporting in November 2026.)

### Why not the Claude Agent design?

OpenCode's Claude Agent turns off Claude Code's tools and gives Claude OpenCode's tools, prompt and agent loop instead.
Done with agy, that is the "raw model proxy for an external agent loop" that Section 6 prohibits.

The first version of this plugin did it anyway: a custom agent with `tools: []`, OpenCode's tools over MCP, and
OpenCode's system prompt. In real OpenCode, every request failed with `RESOURCE_EXHAUSTED (429)`. The cause was one
string from OpenCode v2's system prompt, `tools.opencode.session_move`. In a system prompt, Google's gateway rejects
it on every model, even in a plain `agy acp` with the default agent, while the same string in a user message passes.
That looks like a deliberate fingerprint of OpenCode's harness, matching the
[reported bans](https://discuss.ai.google.dev/t/antigravity-account-disabled-violation-of-terms-of-service-requesting-support/123014)
of accounts that used OpenCode with Antigravity quota.

## Usage

These checks were run on Gemini 4 Hydrogen (Low), using agy's own per-turn token reports:

| Test | Result |
| --- | --- |
| Follow-up turn in the same session | new message only (28–143 chars sent), about 10k of 12k input tokens read from cache |
| Question, then answer | 2 turns, no failed or repeated tool calls |
| OpenCode compaction | one `/compact` turn in the same agy session (12k cached input); the next turn still knows earlier facts |
| Session title | free (agy's title is reused; no title request) |

## Limitations

- Code Mode isn't available to agy models, so neither are the tools that only exist inside it (automations, the
  in-app browser, session and worktree tools). agy has its own `/schedule` and `/browser`. Automations you set up
  in OpenCode still work, because they send prompts to the session.
- agy reads the `opencode` server's tool list when a session starts, so tools added later reach agy in its next
  session.
- Remote MCP servers that sign in through OpenCode's OAuth don't get OpenCode's tokens. Add them to agy directly with
  `agy mcp add`, so agy signs in itself.
- agy's `/compact` summary isn't exposed over ACP, so OpenCode's history keeps a short placeholder. agy keeps the full
  summary, but if you switch the session to another provider after compacting, that model only sees the placeholder.
- Editing or undoing earlier messages costs one resend of the kept conversation, since agy can't rewind.
- OpenCode permission rules can't restrict agy's edits inside the workspace, because agy doesn't ask for those.
- Side requests (`summary`, slow `title` fallbacks, or `compaction` fallbacks) never spawn or call `agy`. They route to OpenCode's default free model when available, falling back to static plain text. You can also assign `title`, `summary`, and `compaction` to any other model in your OpenCode `agents` config.
- After changing the plugin's code, run `opencode service restart`. The background server caches loaded modules.

## Configuration

| Variable | Purpose |
| --- | --- |
| `OPENCODE_AGY_PATH` | Path to `agy` (defaults to `agy` on `PATH`) |
| `OPENCODE_AGY_DEBUG` | Log what each turn sends and agy's token usage |
| `OPENCODE_AGY_DEFER_MS` | How long an OpenCode tool call can run before agy is told its result will follow (default 170000) |
| `OPENCODE_AGY_DUMP` | Directory to dump each request OpenCode makes, for debugging |

## Tests

These run against your real `agy`, on Gemini 4 Hydrogen (Low):

```sh
bun test/drive.ts      # tool calls, permissions, continue path
bun test/sync.ts       # interrupt, edit/undo, switching from another model
bun test/features.ts   # MCP passthrough, questions, compaction (HTTP_MCP=1 adds a remote server)
bun test/bridge.ts     # OpenCode tools over MCP: same-turn results and late results
```

## License

MIT
