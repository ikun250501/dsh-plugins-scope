# Plugin Scopes

Manage whether third-party plugins are active per session. One inheritance chain: **global default → workspace override → session override**. Each level is only on / off / inherit, and the rightmost column is always the effective result.

![Three-level inheritance](preview.svg)

## What it solves

Some plugins are only wanted for certain work or certain sessions:

- Plugins that inject tools or prompt sections (`dsh-ops`, `modlens`, `billion-context`) are not needed in every session; turning them off saves context and avoids accidental calls.
- Wallpaper, themes, and UI panels are process-wide and need no per-session split.
- A single global switch is too coarse.

After installing, each third-party plugin is decided once per level — no more walking up the chain to see what is actually on.

## Usage

1. **Plugin Manager → Scope** tab: global defaults.
2. A workspace's “…” menu → **Plugin Scopes…**: workspace overrides.
3. A session's “…” menu, or the **Plugin Scopes** button next to the new-session row: session overrides.

The dialog lists **session-level** plugins only; wallpaper/UI/manager plugins appear only on the global page. Each row shows its type, controllable capability count, classification reason, and the effective value.

## What “off” means

- It never uninstalls, deletes, or rewrites the plugin's config; it only stops being effective at that level.
- Tools, prompt sections, contexts and skills: from the next model request the tools disappear from the tool list and calls are rejected; prompt sections and contexts are no longer injected; skills disappear from the catalog and cannot be loaded by name. Turning it back on restores them.
- **Request interceptors** (plugins that rewrite model requests through `llm/stream`, e.g. `billion-context`): turning them off makes that session's model requests skip their listeners immediately. This is a per-session bypass at the `llm/stream` dispatch point; the plugin stays installed.
- Global-only plugins: removed from / added back to the profile bundle list; a web restart is required.
- Official plugins are excluded; base UI bundles are protected from this plugin's toggle.

## Classification

The plugin's own description (`package.json` / `dsh-plugin.json` description; README only when no description exists) is checked:

- tools, models, prompts, context, memory, skills, commands, remote, vision, QQ/bot/companion → **session-level**;
- wallpaper, theme, skin, UI, panel, manager, cleanup, cookie, notification → **global-only**;
- otherwise fall back to whether it registers tools/prompts, then global-only.

There is intentionally no manual type override, so a row can never claim to be session-level without a capability to hide.

## Limits

- Client-only UI plugins load once per web boot and cannot disappear per session; only the global switch applies.
- Plugins that register tools dynamically at runtime (e.g. `billion-context` after connecting) keep the tool filter per session; if they also rewrite `llm/stream`, their listeners are skipped per session as well.
- Forked sessions and subagents read the parent session's overrides along the parent chain (not copied); if the parent session is deleted they fall back to the workspace.
- Third-party only; official plugins and the built-in manager/install/update/market are untouched.

## Install / uninstall

Install it like any bundle, or add the package directory to the profile bundle list and restart.

Uninstall by removing this bundle. It does not remove managed plugins or their configs; only its own store (`storages/plugin-scopes/<profile>.json`) goes away.
