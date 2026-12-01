# dsh-plugins-scope

[中文](README.md) | English

[![npm](https://img.shields.io/npm/v/dsh-plugins-scope)](https://www.npmjs.com/package/dsh-plugins-scope)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.x-6f42c1)](https://github.com/deepseek-ai/deepseek-harness)

> A **DeepSeek Harness (DSH)** plugin that scopes third-party plugins across **global / workspace / session**, with tri-state inheritance.
>
> Each layer is simply **on / off / inherit**. Inherit is the default. Official plugins and base UI do not participate.

![tri-state inheritance](docs/preview.svg)

## Features

- **Tri-state inheritance** — a session inherits its workspace, a workspace inherits global; any layer that was never changed follows its parent.
- **Automatic classification** — reads each package description to separate “session-scoped” plugins (tools, models, prompts, skills, agents) from “global-only” plugins (wallpapers, themes, UI, managers).
- **Five real enforcement points** — turning a plugin off removes its tools from the model schema, stops its prompt sections and contexts from being injected, hides its skills, and skips its `llm/stream` hooks. It is not a UI-only switch.
- **Three entry points** — Plugin Manager → **Scope** tab; Workspace “…” menu → **Plugin scope…**; Session “…” menu / New Session row → **Plugin scope**. The workspace/session menu items carry their own SVG icon, alongside Rename and Delete.

## What "off" means

| Kind | After turning off |
| --- | --- |
| Tools | Gone from the schema on the next model request; direct calls fail |
| Prompt sections / contexts | Not injected on the next request |
| Skills | Invisible and unreadable in that session on the next request |
| `llm/stream` hooks | That session skips the plugin's listeners on the next request |
| Pure UI / global services | Global toggle only; flips the profile bundle and asks for a restart |

Limitations: pure client UI is loaded once per web boot; a plugin's own timers/background services are not stopped by “off”. Forked sessions and subagents read the parent session's overrides first (walking the parent chain, not copying them); if the parent is deleted they fall back to the workspace. This plugin is a scope manager, not a sandbox.

## Install

Requirements: DSH `0.2.2-rc.x`, Node.js `>= 24.9`.

```bash
# From npm
dsh plugin --profile <profile> add dsh-plugins-scope

# From GitHub
dsh plugin --profile <profile> add github:ikun250501/dsh-plugins-scope
```

In the desktop client you can also use the plugin manager: `plugin_manager install_bundle target=<package>`.
Restart the instance if it asks you to.

## Usage

1. **Plugin Manager → Scope** — set the global default for every third-party plugin.
2. **Workspace “…” → Plugin scope…** — override for that workspace only.
3. **Session “…” or the New Session row** — override for that session only; changes apply on the next step.

## Compatibility

The plugin patches DSH internals:

- `ToolsService.resolve`
- `SystemPrompt.assemble` / `SystemPrompt.context`
- `SkillsService.list` / `get`
- `EventsService.waterfall` (only `llm/stream`)
- client slots / commands (filtered by package; terminal/pty exempt)
- `plugin-scopes/api` (`connection.requestRejection` + POST + custom header)

These are internal implementations, not a stable public API. A DSH upgrade may break them. After upgrading DSH, verify in a throwaway session that turning a plugin off really removes its tools/prompts.

## Uninstall

1. Remove `dsh-plugins-scope` in the plugin manager (or run `plugin_manager remove_bundle`).
2. Confirm it is gone from the profile `package.json` dependencies and `dsh.profile.bundles`.
3. Optionally delete `storages/plugin-scopes/<profile>.json` to remove saved scopes.

## Development

```bash
npm run check   # node --check index.js && node --check client.js
```

Layout:

- `index.js` — host side: storage, resolution, classification, the five enforcement points.
- `client.js` — scope tab, workspace/session menus, new-session entry.
- `cordis.patch.yml` — bundle entry (`plugin-scopes`).
- `docs/DETAIL.md` — full behavior and boundaries.

## License

MIT.
