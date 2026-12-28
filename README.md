# cursor-acp

> **Why does this exist?** Cursor published their own ACP client ([docs](https://cursor.com/docs/cli/acp#ide-integrations)), but using it in Zed was rough as I somehow had to permit tool calls the whole time.

Disclaimer: I am not affiliated with Cursor or Zed. This project is a personal experiment and should not be considered an official product of either company. I am a big fan of both products and wanted to combine what I like with both of them: An amazing editor and a great AI coding agent (and composer-1, holy this model flies xD).

An [Agent Client Protocol (ACP)](https://github.com/agentclientprotocol/agent-client-protocol) adapter for the [Cursor SDK](https://cursor.com/docs/sdk/typescript), enabling Cursor's coding agent in [Zed](https://zed.dev) and other ACP-compatible clients.

## About

This is an `ai-assisted` personal project aimed at bringing Cursor's agent into Zed. Prompt execution uses `@cursor/sdk`; the adapter adds ACP session persistence, history replay, model and mode controls, and Zed-friendly configuration options.

**Based on [claude-code-acp](https://github.com/zed-industries/claude-code-acp)** by Zed Industries - the original ACP adapter for Claude Code that served as the architectural foundation for this project.

## Features

### Cursor SDK backend

- **Smart Auto Review by default**: New sessions create local SDK agents with `local.autoReview: true`. Cursor's classifier runs the calls that it approves, and the adapter asks you about the rest.
- **Approval of single tool calls**: When Auto Review does not approve a call, the run waits and the client gets a `session/request_permission` for this call, with the command or the diff and the reason of the review. “Allow once” runs only this call. “Always allow” runs it, switches the session to Yolo, and asks no more in the same run. When the session cannot be saved, it stays in Auto Review and only this call runs. “Reject” refuses the call, tells the model so, and the run goes on. A request for a command names the directory when it is not the one of the session. Calls of subagents ask in the same way. Yolo never asks. Plan and Ask refuse such a call without asking.
- **Auto Review instructions**: The `autoRun` instructions in `.cursor/permissions.json` of the workspace and in `~/.cursor/permissions.json` tell Auto Review what to block or allow, because the adapter loads the user and project settings. Instructions of your Cursor team replace both files. The project file can loosen the review, so check it in a workspace that you do not trust.
- **Correct SDK mode lifecycle**: Auto Review is an agent-level SDK option. Switching review policy closes and resumes the same SDK agent with the new policy; the SDK's unrelated crash-recovery `force` flag is never used to skip an approval.
- **Stable prompt lifecycle**: Standalone Cursor transport diagnostics fail the ACP turn instead of being treated as successful replies. Cancellation drains final SDK events and retires an unresponsive agent after a bounded wait. When the client closes the connection or stops the adapter (SIGTERM or SIGINT), the adapter cancels the running turns before it exits, so the saved agents do not keep a run that never ends. If an earlier process was killed during a run, the next prompt of that session expires the old run and continues.
- **Message order**: Each step of a reply gets its own ACP `messageId`. A step ends at a tool call, at a message sent into the running turn, and when a thought follows text. Clients that join chunks by `messageId`, such as JetBrains Air, then show the text and the tool calls in the order they happened.
- **Automatic retry for temporary failures**: When Cursor rate-limits a run or the connection drops, the adapter retries once a second, up to 30 times, and sends a notice when it starts retrying. Cancel stops the wait. A retry continues the interrupted turn from the last step that the SDK saved, in the same mode, and does not send the prompt again. A tool call that Cursor reports again updates the one that the client already shows. When the SDK saved nothing of the turn, the retry resends the prompt, and the messages that you added during the turn follow. If tools already ran in that case, it asks the model to check the current state and continue instead. A run can fail after the final answer, while it works on an added message or on the result of a background subagent. If Cursor lost that work, the adapter sends the added message again or asks the model to continue. A retry also sends a prompt when you changed to or from Plan or Ask in the meantime. Usage-limit, sign-in, and conversation-length errors are not retried. Each of these errors says what happened and whether earlier edits were kept, and the raw SDK error (code, request id, model) is logged to stderr.
- **Model parameters**: Canonical SDK model IDs, thinking/reasoning/effort levels, fast values, context window sizes, and variants flow into SDK model selections. The adapter keeps the catalog's original parameter ids.
- **New models**: The SDK checks a model against a model list that it keeps for about 5 minutes. When Cursor adds a model in the meantime, the adapter checks the model against the current list instead, so the new model works at once. Sessions that open within 30 s share one model list request. A session that opened offline or before a login gets its models after `/login`, with `/model`, or before the next prompt. Opening a session and running a turn wait at most 5 s for the list and then go on with the models that are known.
- **Context window and token usage**: Models with an SDK `context` parameter (for example `272k` / `1m`) get a **Context** selector. During and after each turn, the adapter updates context window usage from exact SDK per-model-call token counts (`model-call-completed`) and sends `usage_update` with the tokens in context and the window size. `usage_update.cumulativeUsage` is the total of the tokens that the session has used since it was opened, also in failed runs. The SDK does not report the tokens of subagents, so they are not in this total. Clients that advertise `clientCapabilities.session.tokenUsage` also get a `token_usage` update with the tokens and the model of each model call. For Auto, the update has no model, because the SDK does not say which model Cursor selected.
- **Conversation compaction**: `/summarize` (alias `/compact`) compacts conversation context via `agent.summarize()`. Compaction progress goes out as ACP `compaction_update` when the client advertises `clientCapabilities.session.compaction`, or as `notice` updates otherwise. The summary text of `/summarize` follows as `compaction_summary_chunk`; the SDK gives no text for an automatic compaction. `session/cancel` stops a running summarization.
- **Session cost**: After each turn, and when a session is resumed or loaded, the adapter reads the billed cost of each SDK agent of the session (`Agent.getUsage`) and sends the total in `usage_update.cost`. `amount` is the amount Cursor charged, in USD (0 for usage included in your plan). `_meta.rawCostUsd` is the undiscounted model token cost. Cursor reports cost some seconds after a turn, so the adapter reads it again 10 s and 30 s after the turn. If the model has no `context` parameter, the update has `size: 0` (window size unknown). Cursor makes this data available only on some accounts. On other accounts the SDK returns `feature_unavailable`, and the adapter sends no cost.
- **MCP and images**: ACP-provided stdio/HTTP/SSE MCP servers and images (image chunks and embedded image resources with inline data) are forwarded to the SDK. The SDK takes no image URLs for local agents, so an image URL goes into the prompt text as a link.
- **Browser steps of MCP servers**: A tool call of an MCP server can need a step in the browser, for example to connect an account. When the client advertises `clientCapabilities.elicitation.url`, the adapter sends an `elicitation/create` request with the URL. After you accept it, a permission request asks whether you have finished the step. “Continue” runs the tool call again, and “Cancel” stops it. This works in every mode that has MCP tools. A cancelled turn declines the step.
- **Tool calls**: Each SDK tool gets a title and an ACP kind, for example `Grep "beta" in src` as a search or `Delete a.txt` as a delete. A file edit shows its diff, and search, list, lint, and MCP results show as text or images. A tool call that failed or was not approved shows the reason. Shell output streams live to the client terminal view when the client advertises `_meta.terminal_output` (Zed) or `_meta.terminal_output_delta` (JetBrains Air), and else to a code block. A todo list becomes an ACP plan, and `createPlan` emits a markdown `plan_update` when the client advertises `clientCapabilities.plan`.
- **Agent, Plan, and Ask**: Plan uses the SDK's `plan` send mode. Ask creates a no-tools SDK agent.

### Wrapper compatibility

- **ACP session lifecycle**: Supports `new`, `load`, `resume`, `fork`, `close`, `delete`, `status`, `options`, `set_title`, and `list` session operations, plus `auth/status`, `auth/status_update`, and `logout`. The adapter sends `auth/status_update` when the login changes and when Cursor no longer accepts it in a run. `session/close` cancels the running turn and frees the session's SDK agent; a later `session/resume` or `session/load` restores the session. `session/delete` removes local history and deletes the local SDK agent. Initial `configOptions` on `session/new`, `session/load`, `session/resume`, and `session/fork` are applied in order.
- **Session persistence & history replay**: Stores the visible history locally: the user messages, including messages sent into a running turn, and the assistant replies, also the part of a reply before a cancel or an error. `session/load` replays this history before it answers, as the protocol requires. `session/resume` and `session/fork` do not replay it, because the client already has it. Resume and load continue the saved local SDK agent, so the model keeps the full earlier context. If that agent is not in the SDK store, the adapter starts a new agent and sends a notice. If the client opens a session with another `cwd`, the adapter moves its history to that workspace and copies the agent; when it cannot copy the agent, the next prompts carry the visible history until a turn has ended or could be resumed.
- **Session fork**: `session/fork` copies the source session's local SDK agent (its conversation checkpoint and record) to a new agent, and copies the visible history and the mode, model, and parameter settings. If the source is in a turn, the fork starts from the last finished turn. If the agent cannot be copied, the prompts of the fork carry the visible history (the newest 100,000 characters) until a turn has ended or could be resumed, and the adapter sends a notice. The SDK has no fork API, so the copy uses the SDK's public `LocalAgentStore` interface.
- **Session listing**: Lists past local sessions with optional cwd filtering and pagination
- **Model listing and selection**: `/model` and ACP config options use the SDK catalog. They accept catalog IDs, SDK aliases, and parameters in brackets, such as `gpt-5.6[reasoning=high,fast=true,context=1m]`, and they reject unknown models. A Cursor CLI ID that the catalog does not list, such as `gpt-5.6-high-fast`, selects the model with these values. Picking a model that has its own ID for a fast or thinking variant sets that value; other Fast, Thinking, and Context choices carry over to the next model.
- **ACP 1.4 controls**: Clients that advertise boolean config support receive Fast and on/off Thinking parameters as native toggles; older clients receive a select fallback. Multi-level thinking/reasoning/effort parameters remain selectors. After `session/set_config_option`, the adapter sends `config_option_update` so dependent Fast and Thinking controls appear immediately.
- **SDK authentication**: `/login`, `/logout`, `/status`, and ACP terminal authentication use Cursor SDK credentials. Browser login is stored under `~/.cursor/sdk/auth.json` and expires after 90 days. A key from the environment has priority over it (see [Authenticate](#authenticate)). `/login` and ACP authentication check the stored key with Cursor and start a new login when it was revoked.
- **Optional Yolo mode** (`yolo`): Disables Auto Review for unrestricted local SDK execution.
- **Commit and PR attribution**: Honors Cursor's global `cli-config.json` attribution flags. Project `.cursor/cli.json` does not override them.

### Known limitations

- Cursor SDK authentication is separate from `cursor-agent` CLI authentication. Run `/login`, `cursor-acp login`, or set an API key in the environment.
- The legacy CLI runner (`CursorCliRunner`) cannot ask for approval. A call that the CLI refuses is only shown as failed.
- The SDK does not report the tool calls of subagents. A subagent call that needs your approval appears in the parent session, and it shows as completed when you allow it, not when it ends.
- A team admin can turn Auto Review off for the team. The SDK then uses the mode that the team allows, for example an allowlist, and asks you about the calls outside of it.
- Auto Review reduces confirmation noise but is not a security boundary. Use sandboxing and normal least-privilege practices for untrusted workspaces.
- A retry cannot take back text that the client already shows. When the connection drops in the middle of a text, the client shows this part and then the text of the retry.
- `debug` mode is not exposed.
- A command that the agent starts in the background, such as a dev server, keeps running between prompts. It stops when the session closes, when you switch to or from Yolo or Ask, and after a login or logout, because the adapter then closes the SDK agent.
- For models that do not advertise a `context` parameter, the SDK does not report the window size. Thus `usage_update` is sent for them only to carry the used tokens and the session cost, with `size: 0`. For non-SDK runners that do not emit per-model-call token counts, context usage falls back to a linear-growth estimate.

## Breaking changes (SDK backend and Auto Review default)

Version 0.9.0 moves prompt turns to `@cursor/sdk` instead of `cursor-agent --print`. SDK authentication is separate from Cursor CLI authentication, and **Auto Review is the shipped default for new sessions**.

### Configuration defaults

Use ACP `default_config_options` with Zed versions that support ACP config defaults. The adapter still accepts legacy inline defaults and reads `CURSOR_ACP_DEFAULT_MODE`, `CURSOR_ACP_DEFAULT_MODEL`, and `CURSOR_ACP_DEFAULT_THINKING` as fallbacks.

### Legacy Yolo mode name aliases removed

Older builds accepted `bypassPermissions` and `autoRunAllCommands` as synonyms for **`yolo`** in `default_mode` and in `/mode`. Those names are **no longer accepted**—use **`yolo`** (or pick **Yolo** in the client).

### Auto-review mode (`auto-review`)

- **What it is**: Cursor SDK Smart Auto Review, enabled with `local.autoReview: true` on local agents.
- **Default**: The adapter starts in `auto-review` unless the client or environment explicitly chooses another mode. Legacy `default` values normalize to `auto-review`.
- **Remaining prompts**: The client asks you about each call that the classifier does not approve. Choosing “Always allow” switches the session to Yolo.
- **What it is not**: Not Yolo, Bugbot/PR review, or a sandbox/security boundary.

### Yolo mode (`yolo`)

- **What it does**: Creates/resumes the local SDK agent with Auto Review disabled. This is the SDK's headless “run everything” behavior.
- **Leaving Yolo during a run**: A change to another mode applies from the next Cursor run on. The current run asks for no approvals until it ends, also for the messages that you add to it. A notice says so. Cancel the turn to stop the run at once.
- **Configuration**: Set `default_config_options.mode` to `yolo` or choose Yolo in the mode picker. Do not use removed aliases such as `bypassPermissions` or `autoRunAllCommands`.

The same notice is linked from [`docs/breaking-changes.md`](docs/breaking-changes.md).

## Slash Commands

| Command      | Description                                      |
| ------------ | ------------------------------------------------ |
| `/help`      | Show available commands                          |
| `/model`     | Switch or display the current model              |
| `/mode`      | Switch or display the current mode               |
| `/status`    | Show login status                                |
| `/login`     | Authenticate with Cursor                         |
| `/logout`    | Sign out of Cursor                               |
| `/summarize` | Summarize the conversation to free context       |
| `/compact`   | Alias for `/summarize`                           |
| `/version`   | Show adapter version, build time, and start time |

Project and user slash commands/skills discovered by the adapter are added to the ACP command list. Skills are found in every `.cursor/skills` and `.agents/skills` directory in the workspace, including nested ones (hidden directories and `node_modules` are skipped). Links to skills, commands, and these directories are followed. Spaces in a name become `-`. A custom command cannot replace a built-in command; a skill with the name of a built-in command is listed as `skill:<name>`. A skill nearer to the workspace root overrides a nested skill with the same name. Text after a skill command, as in `/deploy to staging`, goes to the model after the skill.

## Installation

```bash
nub install
nub run build
```

This compiles the project and produces the `cursor-acp` binary entry point at `./dist/index.js`. `@cursor/sdk` natively honors global commit and PR attribution settings from `~/.cursor/cli-config.json` (or `$CURSOR_CONFIG_DIR/cli-config.json`) when the `user` setting source is enabled.

### Adding to PATH

For Zed to find the `cursor-acp` command, it needs to be available on your PATH. Choose one of the following options:

**Option A — npm link (recommended)**

Run `npm link` inside the repository root to symlink the `cursor-acp` binary globally:

```bash
npm link
```

**Option B — manual symlink**

Create a symlink manually:

```bash
ln -s "$(pwd)/dist/index.js" /usr/local/bin/cursor-acp
```

Verify the binary is accessible:

```bash
which cursor-acp
```

## Usage

### Run directly

```bash
nub run start
```

Or use the binary:

```bash
cursor-acp
```

### Authenticate

Authenticate the Cursor SDK in a browser before starting a session:

```bash
cursor-acp login
```

Instead of a login, you can give the adapter process an API key. The SDK uses the first of these that has a key:

1. `GROK_BUILD_API_KEY`
2. `CURSOR_API_KEY`
3. `CURSOR_API_KEY_FILE`, the path of a file with the key (default: `/run/cursor/secrets/CURSOR_API_KEY`)
4. `CURSOR_SERVICE_ACCOUNT_KEY`
5. the stored login
6. the identity of the machine, on a machine where the SDK finds one. When Cursor refuses it, you need a login

Run `cursor-acp logout` to remove the stored SDK credential. A key from the environment remains active until you remove it from the environment of the adapter process. `cursor-acp --help` lists the commands, and `cursor-acp --version` shows the version.

### Configuring Zed

Open your Zed settings file via the Command Palette (`zed: open settings`) and add a custom agent server entry under `agent_servers`:

```json
{
  "agent_servers": {
    "Cursor": {
      "type": "custom",
      "command": "cursor-acp",
      "args": [],
      "default_config_options": {
        "mode": "auto-review",
        "fast": false
      }
    }
  }
}
```

If `cursor-acp` is not on your PATH, use the full absolute path to the entry point instead:

```json
{
  "agent_servers": {
    "Cursor": {
      "type": "custom",
      "command": "/absolute/path/to/cursor-acp/dist/index.js",
      "args": [],
      "default_config_options": {
        "mode": "auto-review",
        "fast": false
      }
    }
  }
}
```

#### Default mode, model, Fast, and Thinking

Zed versions with ACP config defaults apply initial controls from `default_config_options`; they may send these as follow-up `session/set_config_option` requests after creating the session. The adapter then sends a `config_option_update` so dependent Fast and Thinking controls appear immediately. When the client also advertises boolean config support, Fast and on/off Thinking parameters appear as native toggles in the agent panel:

```json
{
  "agent_servers": {
    "Cursor": {
      "type": "custom",
      "command": "cursor-acp",
      "args": [],
      "default_config_options": {
        "mode": "auto-review",
        "model": "composer-2.5",
        "fast": false,
        "thinking": "high",
        "context": "1m"
      }
    }
  }
}
```

- `mode` — one of `auto-review`, `yolo`, `plan`, or `ask`. Omit it to use the shipped `auto-review` default; legacy `default` values still work as an alias.
- `model` — optional canonical model ID from the Cursor SDK catalog.
- `fast` — boolean toggle when the selected model advertises a `fast` parameter.
- `thinking` — ACP config id for the selected model's `thinking`, `reasoning_effort`, `reasoning`, or `effort` parameter. When a model has both an on/off `thinking` parameter and an effort parameter, this control sets the effort, and the adapter keeps the model's default thinking switch. For on/off parameters, use `true` or `false`. Multi-level parameters use catalog values (for example `none` / `low` / `medium` / `high` / `xhigh` / `max`, or Effort `low` / `high`). The picker label also comes from the SDK catalog.
- `context` — maximum context window, when the selected model advertises a `context` parameter. Use a catalog value such as `200k`, `272k`, `300k`, or `1m`. Values the model does not offer fall back to the model default.

Legacy Zed fields (`default_mode`, `default_model`, `default_fast`, `default_thinking`, and `default_context`) remain accepted for compatibility. There is no adapter-specific config file. Environment fallbacks are `CURSOR_ACP_DEFAULT_MODE`, `CURSOR_ACP_DEFAULT_MODEL`, `CURSOR_ACP_DEFAULT_THINKING`, and `CURSOR_ACP_DEFAULT_CONTEXT`.

The mode picker lists **Auto-review**, **Yolo**, **Ask**, and **Plan**. Model-specific **Fast** and **Thinking** controls appear when the SDK catalog advertises `fast`, `thinking`, `reasoning_effort`, `reasoning`, or `effort` parameters. The ACP config id stays `thinking` even when the SDK parameter is `reasoning_effort`, `reasoning`, or `effort`; the picker label follows the catalog (for example **Effort**). Clients that advertise boolean config support receive parameters offering exactly `true` and `false` as toggles. Other clients receive select controls, and multi-level reasoning parameters remain selectors on all clients. A **Context** selector appears when the SDK catalog advertises a `context` parameter for the selected model. Models and parameter values that run only in Max Mode show a **(Max Mode)** label.

### Prompts during a running turn

When you send a prompt while a turn is running, the message joins that turn. The Cursor SDK delivers the text into the running Cursor run at the next model step (Cursor SDK steering). When the SDK cannot take the message, for example because it has images, the message gets a Cursor run of its own after the current run, in the same turn. Messages sent after it wait for that run too, so the order stays the same. If the turn fails before that run, a notice asks you to send the message again. An adapter command such as `/model` or `/mode` needs an idle session, so it waits and runs as the next turn. `session/cancel` also cancels waiting prompts. Set `CURSOR_ACP_STEERING=0` to reject prompts during a running turn instead.

JetBrains Air and JetBrains AI Assistant do not send a second `session/prompt` during a turn. They use the `_session/steering` extension instead:

1. The adapter declares `_meta.steering.supported` at the top level of the `initialize` response. The clients then enable **Send now** for queued messages.
2. The client sends `_session/steering` with `{ sessionId, prompt }`. While a turn runs, the adapter answers `{ "outcome": "injected" }` at once, and the message joins the turn as described above.
3. Without a running turn, or for an adapter command, the adapter answers "method not found", and the client sends the message as the next turn. A client that sends `_meta.steering.idleBehavior: "promptRequired"` gets `{ "outcome": "promptRequired", "reason": "noRunningTurn" }` instead when no turn runs.

### Client capabilities

- **Notices** — clients that advertise `clientCapabilities.session.notices` receive `notice` updates for warnings such as a missing saved session, a warning of the Cursor SDK, or a Cursor rate-limit retry.
- **URL elicitation** — clients that advertise `clientCapabilities.elicitation.url` receive the browser steps of MCP servers as `elicitation/create` requests and `elicitation/complete` notifications. For other clients, the MCP server is told that no browser step is possible.
- **Subagents** — clients that advertise `clientCapabilities.subagents` receive `subagent_update` and `session_message` updates for Cursor `task` tool calls. The tool call itself still appears in the parent session. For other clients, the tool call shows the reply of the subagent.

The adapter accepts a `session/new` or `session/load` request without `mcpServers`, and it ignores malformed `mcpServers` entries. The maximum size of one incoming ACP message is 256 MiB. Set `CURSOR_ACP_MAX_MESSAGE_BYTES` to change it.

### Using in Zed

1. Open the Agent Panel with `Cmd+?` (macOS) or `Ctrl+?` (Linux)
2. Click the `+` button in the top right and select **Cursor**
3. On first use, select the Cursor SDK login method or run `/login`
4. Auto Review is already the default. Choose **Yolo** only when you explicitly want unrestricted local tool execution.

You can also bind a keyboard shortcut to quickly open a new Cursor thread by adding the following to your `keymap.json` (open via `zed: open keymap file`):

```json
[
  {
    "bindings": {
      "cmd-alt-u": ["agent::NewExternalAgentThread", { "agent": "Cursor" }]
    }
  }
]
```

### Debugging

If something isn't working, open Zed's Command Palette and run `dev: open acp logs` to inspect the ACP messages being sent between Zed and cursor-acp.

Set `CURSOR_ACP_DEBUG_LOG=1` if you also want the adapter to write the client capabilities that it received to `~/.cursor-acp/logs/debug.log` (or `$CURSOR_ACP_CONFIG_DIR/logs/debug.log`).

### Development

```bash
nub run dev
```

### Testing

```bash
nub run test           # Run tests in watch mode
nub run test:run       # Run tests once
```

### Linting & Formatting

```bash
nub run lint          # Check with Oxlint
nub run lint:fix      # Apply safe Oxlint fixes
nub run format        # Format with Oxfmt
nub run format:check  # Verify formatting without writing files
nub run check         # Run lint, format check, and typecheck
```

Oxlint and Oxfmt use their repository-level configurations. Source indentation uses tabs rendered at a width of four spaces, as configured in `.oxfmtrc.json` and `.editorconfig`.

## Migration Notes

- See **Breaking changes (SDK backend and Auto Review default)** when upgrading from the CLI-backed adapter.
- Commit and PR attribution is read only from the global Cursor CLI config; project `.cursor/cli.json` attribution is ignored.
- `auto-review`, `yolo`, `ask`, and `plan` are the advertised modes
- `default`, `acceptEdits`, `agent`, and `autoReview` are accepted as compatibility aliases for **`auto-review`**. For Yolo, use **`yolo`**—`bypassPermissions` and `autoRunAllCommands` are no longer accepted (see **Legacy Yolo mode name aliases removed**)
- `debug` is not exposed
- SDK settings are loaded from Cursor's user and project setting sources. The project source loads rules, skills, and `AGENTS.md` from the workspace, and it also enables project MCP servers and hooks in `.cursor/`.
- Workspace roots: the session `cwd`, the ACP `additionalDirectories`, and, when `cwd` is not inside a Git repository, each direct subfolder that is a Git repository or has `.cursor`, `.agents`, or `AGENTS.md`. The SDK treats rules in a subfolder of `cwd` as nested rules: they apply when the agent works with files in that subfolder. To apply a rule in all chats, put it in `<cwd>/.cursor/rules/` (a symlink to a folder inside the workspace also works).

## Project Structure

```
src/
├── index.ts                    # CLI entry point
├── lib.ts                      # Library exports
├── run-acp.ts                  # ACP connection over stdio and shutdown
├── cursor-acp-agent.ts         # ACP methods, session lifecycle, and turns
├── session-state.ts            # State of a session and of a turn
├── session-defaults.ts         # Session defaults that clients send
├── session-config-options.ts   # Mode, model, fast, thinking, and context controls
├── session-notifier.ts         # Ordered session updates and notices
├── session-cost.ts             # Session cost
├── session-storage.ts          # Session persistence and history replay
├── prompt-turn.ts              # Steering, cancellation, and history of a turn
├── message-runner.ts           # One message on Cursor, with retries
├── compaction.ts               # Compaction updates
├── assistant-reply.ts          # ACP message ids for each step of a reply
├── context-usage.ts            # Turn token usage and context window estimates
├── cursor-runner.ts            # Prompt execution interface
├── cursor-sdk-runner.ts        # Cursor SDK implementation
├── cursor-sdk-run.ts           # Events of one SDK run
├── cursor-sdk-fork.ts          # Copy of a local SDK agent
├── cursor-sdk-event-adapter.ts # SDK messages to runner events
├── cursor-event-mapper.ts      # Runner events to ACP updates
├── cursor-run-failure.ts       # Failure kinds and their messages
├── tool-approval.ts            # Permission requests for tool calls
├── mcp-elicitation.ts          # Browser steps of MCP servers
├── tools.ts                    # Tool titles, kinds, and results
├── subagents.ts                # Subagent sessions
├── model-id.ts                 # Model ids and their parameters
├── prompt-conversion.ts        # ACP text, context, and image conversion
├── slash-commands.ts           # Slash commands
├── skills.ts                   # Skills
├── auth.ts                     # Cursor SDK authentication
├── settings.ts                 # Mode ids and environment defaults
├── acp-wire-compat.ts          # Repair of incomplete client requests
├── cursor-cli-runner.ts        # Legacy CLI runner (library only)
├── cursor-native-acp-client.ts # Native ACP client (library only)
└── tests/                      # Test files
```

## Configuration

The adapter uses local Cursor SDK agents and keeps wrapper-level compatibility logic for ACP resume, list, and visible-history replay.

### Commit and PR attribution

cursor-acp honors Cursor's [global CLI attribution settings](https://cursor.com/docs/cli/reference/configuration#optional-fields). Defaults match the SDK: both commit trailers and PR attribution are enabled. To disable them, put this in `~/.cursor/cli-config.json` (or `$CURSOR_CONFIG_DIR/cli-config.json`):

```json
{
  "attribution": {
    "attributeCommitsToAgent": false,
    "attributePRsToAgent": false
  }
}
```

Attribution is global-only; Cursor project `.cursor/cli.json` files support permissions, not attribution.

### Session Storage

Sessions are persisted under `~/.cursor-acp/sessions/` (or `$CURSOR_ACP_CONFIG_DIR/sessions/` if set). Each project has an encoded subdirectory; session history is stored as JSONL files with user and assistant messages for resume and replay.

## Requirements

- [Zed](https://zed.dev)
- Node.js 22.13+ (required by the SDK's default local SQLite store)
- [Nub](https://nubjs.com/docs) (for package management and scripts)
- Valid Cursor subscription

## Acknowledgments

This project is based on [claude-code-acp](https://github.com/zed-industries/claude-code-acp) by Zed Industries. Their work on the original Claude Code ACP adapter provided the architectural patterns and protocol implementation that made this project possible.

Transport-failure detection and prompt-cancellation lifecycle hardening are adapted from [T3 Code](https://github.com/pingdotgg/t3code). See [NOTICE](NOTICE) for attribution.

## License

Copyright 2026 Raphael Lüthy. Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) for the full license text. Third-party attributions are listed in [NOTICE](NOTICE).
