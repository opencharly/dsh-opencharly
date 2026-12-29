# dsh-opencharly

OpenCharly's native **DeepSeek Harness** plugin: the git gates, the session controls, the `SOUL.md`
identity and the goal re-arm that a dsh session cannot get from repository files alone. A dsh plugin
is a dependency of the host's profile, so it is installed there, from this repository.

## Install

```sh
dsh plugin --profile web add "github:opencharly/dsh-opencharly#<tag>"
dsh plugin --profile headless add "github:opencharly/dsh-opencharly#<tag>"
```

`dsh plugin` forwards to `pnpm` in the profile directory and adds the bundle to the profile. Restart
the profile afterwards. Pin a release tag, never a branch: the plugin runs the hook scripts of the
session's checkout, and a branch pin makes the pairing undecidable. It needs dsh 0.4.1-alpha.1,
whose hooks bridge it depends on.

## What it does

| Seam | dsh API | What it delegates to |
|---|---|---|
| **Git gates** | `@deepseek-ai/dsh-hooks-claude-code`, `PreToolUse` on `bash` | the checkout's `.claude/hooks/pre-commit-gate.sh` and `pre-push-gate.sh` |
| **Session controls** | the same bridge, `SessionStart` and `Stop` | the checkout's `session-start.sh` and `stop-gate.sh` |
| **SOUL** | `ctx.systemPrompt.section` | the checkout's `SOUL.md`, read at every prompt |
| **Goal re-arm** | `session/event` and `goals.resume` | the `goals` service, on the human's message |

### Hooks

There is no switch for the gates: removing the plugin from the profile turns them off.
`hooks/hooks.json` is the whole wiring, and `hooks/run.mjs` runs each script. The scripts decide
everything; no gate policy lives here. The wrapper does only what differs between dsh and the
harness the scripts were written for:

- **Which checkout.** The session's (or the call's) working directory, or the nearest one above
  it, that holds `.claude/hooks/pre-push-gate.sh`. Outside a checkout every hook is silent.
- **`workdir`.** A `bash` call's `workdir` is passed to the gates as `cwd`.
- **Session id.** It sets `DSH_SESSION_ID`, because dsh's shell does not pass it to hooks.
- **Start context.** The bridge reads SessionStart context from JSON only, so the script's output is
  wrapped.
- **Stop.** The bridge has no loop guard and always sends `stop_hook_active: false`. After one block
  the next Stop of that session says the session is continuing.

The matcher is `bash`, lower case. The umbrella's `.claude/settings.json` matches `Bash`, which
never matches a dsh tool, so it cannot be used as the bridge's config.

### SOUL

The section is read from the checkout of the session the prompt is assembled for, so one dsh process
serving several projects gives each its own. `SOUL.md` is contributed literally
(`interpolate: false`). A checkout without it gets a visible warning in its place; a directory
outside an umbrella checkout gets nothing.

### Goal re-arm

dsh disarms a goal in every new agent, so a resumed process does not continue work no human
re-authorized. This seam keeps that: it re-arms an `active` goal only on a message whose source is
`user`; hook output, goal rounds and runtime notes carry other sources. A paused or blocked goal
stays stopped.

A one-shot `dsh headless --session-id` run on a session with an active goal re-arms it too, then
exits while the goal's next round is starting, with exit code 1.

## Configuration

Every key is optional, and the row's `config:` is replaced whole, never merged. The hooks have no
setting; `lib/config.js` holds the defaults.

```yaml
- id: dsh-opencharly
  config:
    soul:
      enabled: true
      path: SOUL.md
      sectionName: charly:soul
      orderName: DEPLOYMENT_PERSONA_PREFIX
      order: null
      maxBytes: 0
      requireUmbrellaMarker: true
      warnOnMissing: true
    rearm:
      enabled: true
      phase: active
```

The package also raises dsh's goal round budget to 1500 (`cordis.patch.yml`).

## Limits

- A hook that cannot start (no `node` on the shell's `PATH`) lets the command run: that is the
  bridge's behaviour. A gate that ends with any code but 0 or 2, or does not run, holds its command; the gate scripts end at their own deadline, under the hook's 600 s.
- `terminal_*` tools, where a preset enables them, are not gated.
- The bridge has no `SessionEnd`.
- The gates are a discipline backstop, not a security boundary; branch protection and the
  `pr-validator` are.

## Tests

```sh
npm install
CHARLY_UMBRELLA=<an opencharly checkout> node --test test/*.test.js
```

Without `CHARLY_UMBRELLA` the cases that run the real gate scripts are skipped.

## License

MIT — see [LICENSE](LICENSE). History is `git log`: one squash commit per PR, at its CalVer tag.
