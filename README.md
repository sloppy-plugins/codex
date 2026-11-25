# Sloppy Codex plugin

Mirror OpenAI Codex's native approvals, questions, MCP elicitation, and completed
turn messages in Sloppy while keeping Codex's stock terminal UI. Answer in either
place. This repository is independent: it uses the public `@sloppy-plugins/sdk`
and Codex app-server protocol and imports no Sloppy application source.

Canonical public repository: [sloppy-plugins/codex](https://github.com/sloppy-plugins/codex).

## Install and run

Requirements: Codex CLI **0.166.0 or newer**, an installed `sloppy` CLI, Make, npm,
and Node.js **22.23.4+** on 22.x, **24.22.1+** on 24.x, or **26.12.1+**.
Authenticate Codex normally with `codex login` first. From a standalone checkout:

```sh
make deps
make check
make install
make enable
make run
```

Enable **Sloppy Settings → Service → Enable Sloppy Service Server** before
enabling mirroring. Installation is disabled until you explicitly trust the
plugin with `make enable` (`sloppy plugins enable codex`). Enabling a plugin does
not enable the service server. If you enabled it while Sloppy was offline,
repeat the enable command once the server is running.

```sh
sloppy codex
sloppy codex --model YOUR_MODEL --cd /path/to/project
sloppy codex resume --last
```

`SLOPPY=/absolute/path/to/sloppy` selects the CLI. `CODEX_BINARY` selects a Codex
executable, including a path containing spaces. `ARGS` passes native options
through `make run`. Use Codex directly for account management and other utility
commands. The adapter is for interactive conversations, including resume/fork;
it does not replace `codex exec` or provide a separate agent UI.

The adapter owns `--remote`, `--remote-auth-token-env`, and daemon selection;
do not pass those transport flags yourself. Model, working-directory, sandbox,
and approval arguments remain on the native TUI. Config overrides and feature flags
are also passed when starting a private app-server. An existing shared daemon
retains its process configuration. Codex 0.166 does not support named profiles in
app-server mode: use explicit `--config` overrides, or run `codex --profile` directly.
The adapter explains this limitation rather than silently ignoring a profile.
No approval policy is
relaxed, no hooks are automatically trusted, and no global Codex configuration
or existing background server is changed.

Standalone dependency setup uses public `@sloppy-plugins/sdk@0.1.0` from npm.
That SDK version must be published before the default install can succeed.
For development, clone the public SDK separately, run its `make deps build`, then:

```sh
make deps SDK_SOURCE=/absolute/path/to/sdk/typescript
make check
```

The source override applies only to dependency setup; the package manifest keeps
its public dependency. `make package` stages `build/package`, and `make pack`
creates an npm tarball. The distribution bundles the Sloppy SDK, WebSocket
runtime, JSON Schema validation, certificate support, and dependency licenses.
Installed packages need no source checkout, `node_modules`, dependency downloads,
or Codex npm SDK. Codex itself remains a separately installed executable.

Development tooling overrides `minimatch` to 11.0.1 for the
[glob-parts amplification fix](https://github.com/advisories/GHSA-g3hv-75wg-m249).

## Mirroring and lifecycle

One launcher owns one native Codex TUI and one Sloppy SDK session for the entire
execution. On Unix, it first checks the native control socket under `CODEX_HOME`
(or `~/.codex`). If a shared Codex daemon is running, the launcher connects to it
so that daemon-owned conversations remain writable. It never restarts or stops
the shared daemon. Without a running daemon, it starts and owns a private
WebSocket app-server.

A capability-protected WebSocket bound to `127.0.0.1` connects the native TUI to
the adapter. Its credential is passed through a child environment variable,
never in a URL or command-line argument. Private app-servers require a separate
capability token, with only its SHA-256 verifier in the server arguments. Shared
daemon connections use its existing local Unix socket. Browser origins and
unauthenticated clients are rejected at the adapter's listener. The main TUI,
session picker, and previews each retain a separate native app-server connection,
with independent initialization and request IDs. Switching Codex conversations
or closing a picker keeps the same Sloppy SDK session for the entire launcher run.

The bridge forwards the native protocol and observes requests without answering
them. Only an explicit submitted bubble proposal can send a native response.
The first terminal or bubble response wins; a competing response is suppressed.
Transport acceptance is not completion: `serverRequest/resolved` confirms the
native request finished. Turn interruption, native cancellation, or transport
closure clears its mirror. Dismissing a bubble never answers or cancels Codex's
pending request.

Mirrors include:

- Command and managed-network approvals, preserving `availableDecisions`,
  session scope, command-prefix policy amendments, and network policy amendments.
- File approvals with the native item’s create/edit/delete/rename metadata and
  diff. If full changes are unavailable, the card explicitly directs you to the
  terminal; it does not invent a diff or infer a write operation.
- Permission-profile requests with the exact requested access and explicit
  turn/session grant choices.
- Multiple native questions with option labels, descriptions, and allowed
  freeform input. Secret questions remain exclusively in Codex.
- MCP form elicitation with typed simple fields and explicit JSON for complex
  schemas. Answers are validated without coercion or silently dropping fields.
  URL authentication never opens a browser automatically. Unsupported verification
  challenges, schemas, and future request types stay native.
- Final public assistant messages and failed turns. Reasoning, token deltas,
  command output, and intermediate commentary are not mirrored.
  Completion notices from subagent threads are suppressed, using native thread
  source and parent-thread metadata; their approvals and questions still work.
  Only live turns in threads explicitly started, resumed or addressed by this TUI
  connection can notify. Session-picker/history reads and unsolicited daemon
  summary work do not count as interactive work. Completed history and duplicate
  completion events stay quiet. A final answer or native completion older than
  one minute is discarded; long-running tasks still notify when they finish.
  Disconnecting clears cached final answers, so reconnect does not replay them.
  Temporary threads are excluded even when the TUI itself creates them. In
  particular, Codex's [automatic recaps](https://github.com/openai/codex/blob/main/codex-rs/tui/src/app/recap.rs)
  run about 30 minutes after losing focus and can summarize much older work;
  they are not task completions and never generate Sloppy completion bubbles.
  Later turns in a selected conversation must match a TUI start/steer request;
  background broadcasts cannot replace the tracked foreground turn.

The SDK owns Sloppy discovery, TLS 1.3, explicit mutual certificate approval,
heartbeats, reconnect, resume, and restart fencing. The persistent identity/pin
profile is separate for each installed version when launched through Sloppy.
Use `sloppy plugins profile codex@VERSION` to find its profile name. Never unconditionally
accept a certificate in a direct SDK application. A changed server fingerprint
requires independent verification and an explicit trust replacement, using the
CLI's `trust replace` command.

Sloppy can be absent or disconnected while Codex continues normally. Requests
first observed offline remain available in Codex, without queued mirror replies.
Temporary reconnection preserves existing pending associations; a service restart
fences old proposals. A new CLI execution never reuses an old request association.
Closing the TUI stops its Sloppy session and any private app-server it owns.
The helper server’s listener/health/SSH banner stays out of the terminal. Native
startup failures still show their exit status and a short error. On macOS in
full-screen mode, the system `script` utility preserves a real TTY while Sloppy
reduces Codex’s exit footer to a usable `sloppy codex resume SESSION_ID` hint.
Ephemeral proxy URLs and cumulative token counters are omitted. The relay writes
no recording; inline mode and other platforms retain native terminal output.
An existing shared daemon remains running.

Native catalog responses are independent of bubble content. Codex 0.166 can
return a complete marketplace catalog larger than 16 MiB at startup. The native
transport allows frames up to 128 MiB, preserves their JSON unchanged, frames
fragmented input in linear time, and applies backpressure while the TUI consumes
them. Sloppy's notification limits still apply separately. After native failure,
the launcher restores terminal input attributes and disables mouse reporting,
paste/focus modes, and alternate-screen state before returning to the shell.

Expected service outages remain quiet. Unexpected bridge failures write only
allowlisted error codes to the SDK's private, bounded client-session logs beside
Sloppy's connection file. Prompts, file content, answers, raw errors, credentials,
and wire dumps never enter these diagnostics. Session logs are visible through
Sloppy's **Sessions → SDK client log**. Native full-screen rendering, input and
errors are preserved; the macOS exit footer is reduced as described above. Startup errors name missing/unexecutable Codex commands and return a
nonzero exit status.

## Tests

```sh
make check
make package
```

Standalone tests use deterministic native protocol fixtures and a fake SDK
session to cover mappings, exact choices/scopes, terminal/bubble arbitration,
completion races, dismissal, restart fencing, secret inputs, authenticated
loopback transport, and packaging. They do not require model inference.

Optional integration tests accept installed public executables:

```sh
CODEX_BINARY=/absolute/path/to/codex make test
SLOPPY_SDK_SERVICE_BINARY=/absolute/path/to/SloppyService make test
```

The Codex check runs the real app-server and TUI on a POSIX pseudo-terminal
(Python 3 required), with isolated configuration, seeded conversation history,
and a deterministic large marketplace response. It checks conversation switching
through `/resume`, follow-up operations after switching, and resuming threads
already owned by a shared server. It also checks clean exit, backend failure,
and terminal-mode restoration, without starting a model turn. The Sloppy check exercises real protected SDK
sessions, response proposals, completion, and restart fencing. Neither requires
private application sources or a separate checkout of this repository's parent.

Protocol references: [Codex app-server](https://learn.chatgpt.com/docs/app-server)
and [Codex CLI](https://learn.chatgpt.com/docs/cli/reference).
The app-server transport is experimental, so the checked Codex version is
explicit and newer wire shapes are preserved for native handling.

Author: Marat Abdullin <ma@xrlt.net>.

## Install through Sloppy Settings

In Settings → Plugins, browse a catalogue or choose **Load Unpacked…**
and select this repository. Sloppy copies the plugin to its Application Support
folder, checks the declared runtimes, and prepares private dependencies with
progress and cancellation. Changes to this checkout do not alter installed code.
The development manifest pins its SDK to an exact Git commit; Git access uses your
normal credentials. Python/Node.js and Git must already be installed.

Use the version picker to install an older release or replace an installed one.
Sloppy previews saved Actions that will migrate or be removed; choosing an already
installed version merges the two installations. Catalogue maintainers can use the
SDK's `sloppy-catalogue add-plugin` and `add-version` commands after committing the
plugin manifest and source. The catalogue embeds the full manifest and commit.

The `enable`, `disable`, and `run` targets select this checkout's exact plugin
version, including when multiple versions are installed.

## CI and releases

GitHub Actions runs `make deps check pack` on Linux, macOS, and Windows for
pushes to `main`, pull requests, and manual dispatch. Node.js 22, 24, and 26 are covered.
The checks are standalone; Sloppy's service and native agent binaries are optional
integration-test inputs. Release tooling requires Python 3.11+ and an authenticated
GitHub CLI in addition to the build requirements above.

A published stable GitHub Release triggers `.github/workflows/release.yml`.
Its `vX.Y.Z` tag must match `plugin.json` and `package.json` and `package-lock.json`. The build job
checks, tests, and saves the artifacts. Separate jobs publish those exact artifacts
and attach the npm tarball to the GitHub Release. Prereleases do not publish.

Create a GitHub environment named `npm` in `sloppy-plugins/codex`. In the npm
settings for `@sloppy-plugins/codex`, configure a
[trusted publisher](https://docs.npmjs.com/trusted-publishers/) with owner
`sloppy-plugins`, repository `codex`, workflow filename `release.yml`, and
environment `npm`. Allow direct `npm publish` for the workflow. The repository
must be public for npm provenance. No npm token secret is needed.

npm requires an initial manual publication before its trusted publisher can be
configured. For the first release, download the `npm-package` artifact produced
by the release build and publish that exact tarball:

```sh
gh run download RUN_ID --repo sloppy-plugins/codex --name npm-package --dir ./build/bootstrap
npm publish ./build/bootstrap/sloppy-plugins-codex-VERSION.tgz --access public --registry=https://registry.npmjs.org/
```

Replace `RUN_ID` and `VERSION`, configure the trusted publisher, and rerun only
the npm job. It skips a bootstrap upload only when its SHA-512 integrity matches
the saved artifact exactly; it refuses an existing version with different contents.
A later version exercises the first actual OIDC upload. Dependencies install from
`package-lock.json` with `npm ci`; `make lock` refreshes that lockfile in a temporary directory so existing
`node_modules` cannot hide optional dependencies for other platforms.
`SDK_SOURCE` remains an optional local source override.

For subsequent releases, choose one version-bump command:

```sh
make version-bump                 # Increase the patch version
make version-bump BUMP=minor      # Or a minor version
make version-bump BUMP=major      # Or a major version
make version-bump VERSION=1.2.3   # Or an explicit greater stable version
# Review, commit, and push to github.com/sloppy-plugins/codex.
make github-release-dry-run      # Check, package, and preview locally
make github-release              # Create the stable GitHub Release
```

The bump keeps the plugin manifest and package metadata aligned without creating
a commit or tag. The first release can use the current version without a bump.
`github-release` requires a clean checkout, verifies the exact local commit is
available in the canonical GitHub repository, and rejects an existing tag that
points elsewhere. No registry upload happens during dependency setup, checks,
packaging, version bumps, or the release preview. If publication fails, rerun only
the failed job. Published package versions are immutable; different contents
require a version bump.
