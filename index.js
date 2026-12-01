// Third-party plugin scope manager.
//
// One inheritance chain: global default -> workspace override -> session override.
// An entry is only ever "on", "off" or "inherit" at each level. "Off" hides that
// entry's tools inside the affected agent scopes; nothing is uninstalled and no
// configuration is changed. Official @deepseek-ai plugins are never managed.
//
// Enforcement: every agent resolves its tool set through ToolsService.resolve().
// We wrap the resolved set's view(scope) once and drop hidden names per session.
// This hides declarations from the model and rejects execution (the executor
// resolves through the same view).

import fs from 'node:fs';
import zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

export const name = 'plugin-scopes';
export const inject = ['tools', 'systemPrompt', 'webServer', 'workspaceRegistry', 'sessions', 'agents', 'agentPresets', 'agentLoop'];

const API_PATH = '/plugin-scopes/api';
const PATCH_MARK = Symbol.for('dsh.plugin-scopes.resolve-patch');
const REGISTER_MARK = Symbol.for('dsh.plugin-scopes.register-patch');
const HIDDEN_HOOK = Symbol.for('dsh.plugin-scopes.hidden-hook');
const PROMPT_PATCH_MARK = Symbol.for('dsh.plugin-scopes.prompt-patch-v2');
const HIDDEN_PLUGINS_HOOK = Symbol.for('dsh.plugin-scopes.hidden-plugins');
const SECTION_OWNERS = Symbol.for('dsh.plugin-scopes.section-owners');
const CONTEXT_OWNERS = Symbol.for('dsh.plugin-scopes.context-owners');
const STREAM_PATCH_MARK = Symbol.for('dsh.plugin-scopes.stream-patch-v1');
const SKILL_PATCH_MARK = Symbol.for('dsh.plugin-scopes.skill-patch-v1');
const COMPOSE_MARK = Symbol.for('dsh.plugin-scopes.compose-mount-v1');
const STREAM_HOOK = Symbol.for('dsh.plugin-scopes.stream-hook');
const STREAM_STATS = Symbol.for('dsh.plugin-scopes.stream-stats');
const COMMAND_PATCH_MARK = Symbol.for('dsh.plugin-scopes.command-patch-v1');
const COMMAND_OWNERS = Symbol.for('dsh.plugin-scopes.command-owners');

// Bundles that other parts of the profile depend on (base loading, the web shell,
// the betterSidebar provider, or this manager). Turning these off breaks boot, so
// they are listed and never switchable from the UI.
const PROTECTED = new Set([
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@linxin666/dsh-web-ui-all',
  'dsh-plugins-scope',
  'dsh-plugin-scope',
  'dsh-scope-manager',
]);

// Package-name words too generic to prove tool ownership. Without this, a plugin
// named `dsh-plugin-wallpaper-engine` would claim our own `plugin_scope` tool just
// because the word "plugin" is a prefix of the tool name.
const GENERIC_PARTS = new Set([
  'plugin', 'plugins', 'tool', 'tools', 'client', 'core', 'agent', 'agents',
  'server', 'service', 'app', 'web', 'api', 'sdk', 'kit', 'lib', 'common',
  'shared', 'test', 'tests', 'auto', 'model', 'models', 'config', 'data',
  'base', 'main', 'index', 'docs', 'example', 'extension', 'extensions',
]);

// Core tools are registered by the harness itself, never by a profile plugin.
// Runtime attribution walks the caller stack and can occasionally traverse a
// third-party fiber (dsh-ops wraps several core tools), so drop these names when
// merging attributed tools: hiding them would take away `read`, `glob`, `pwsh`
// from every agent instead of hiding the plugin's own tool.
const CORE_TOOLS = new Set([
  'read', 'write', 'edit', 'glob', 'grep', 'bash', 'pwsh',
  'web_search', 'web_fetch', 'todo_write', 'ask_user_question',
  'read_image', 'present', 'skill', 'compress', 'decompress', 'search_context',
  'create_goal', 'update_goal', 'get_goal', 'exit_plan_mode',
  'subagent', 'subagent_fork', 'workflow', 'list_agents', 'send_message', 'wait_agent',
  'job_list', 'job_output', 'job_kill',
  'terminal_open', 'terminal_read', 'terminal_send', 'terminal_signal', 'terminal_close', 'terminal_list',
  'acp_status', 'acp_cache', 'acp_read_original_image',
  'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
  'plugin_manager', 'plugin_market', 'load_workspace_dependencies', 'working_directory',
  'cordis_inspect_list', 'cordis_inspect_query',
  'user_terminal_list', 'user_terminal_read',
]);

// The Host usually runs a profile plugin with cwd at the profile directory, but a
// headless CLI boot keeps cwd wherever the shell was. Resolve the profile from the
// home directory, preferring a real profile directory that lists this bundle.
function dshHome() {
  return process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
}

function activeProfileName() {
  const args = process.argv.slice(2);
  const index = args.indexOf('--profile');
  if (index >= 0 && args[index + 1]) return args[index + 1];
  if (args.includes('web')) return 'web';
  return undefined;
}

function resolveProfileDir() {
  const home = dshHome();
  const profiles = path.join(home, 'profiles');
  const prefer = activeProfileName();
  const candidates = prefer ? [prefer] : [];
  try {
    for (const entry of fs.readdirSync(profiles, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!candidates.includes(entry.name)) candidates.push(entry.name);
    }
  } catch {
    /* no profiles dir */
  }
  for (const name of candidates) {
    const dir = path.join(profiles, name);
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) continue;
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      const bundles = pkg.dsh?.profile?.bundles ?? [];
      const deps = pkg.dependencies ?? {};
      if (bundles.includes('dsh-plugins-scope') || deps['dsh-plugins-scope'] || bundles.includes('dsh-plugin-scope') || deps['dsh-plugin-scope'] || bundles.includes('dsh-scope-manager') || deps['dsh-scope-manager']) return dir;
    } catch {
      /* not a profile */
    }
  }
  return process.cwd();
}

const PROFILE_DIR = resolveProfileDir();

function homeDir() {
  return dshHome();
}

function storageFile() {
  return path.join(homeDir(), 'storages', 'plugin-scopes', `${path.basename(PROFILE_DIR)}.json`);
}

function readStore() {
  const empty = { version: 1, global: {}, workspaces: {}, sessions: {}, presets: {}, defaultPreset: null, types: {}, observed: [], managed: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(storageFile(), 'utf8'));
    return {
      version: 1,
      global: raw.global && typeof raw.global === 'object' ? raw.global : {},
      workspaces: raw.workspaces && typeof raw.workspaces === 'object' ? raw.workspaces : {},
      sessions: raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {},
      types: raw.types && typeof raw.types === 'object' ? raw.types : {},
      observed: Array.isArray(raw.observed) ? raw.observed.filter((name) => typeof name === 'string') : [],
      managed: Array.isArray(raw.managed) ? raw.managed.filter((name) => typeof name === 'string') : [],
    };
  } catch {
    return empty;
  }
}

function writeStore(store) {
  const file = storageFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(store, null, 2));
}

function profileDeps() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROFILE_DIR, 'package.json'), 'utf8'));
    return { deps: Object.keys(pkg.dependencies ?? {}), bundles: pkg.dsh?.profile?.bundles ?? [] };
  } catch {
    return { deps: [], bundles: [] };
  }
}

// Only-global (UI/service) plugins are switched by whether their bundle is in the
// profile's `dsh.profile.bundles`. Edit that one field in place and keep every
// other bundle untouched — the previous pluginManager-based path rewrote the whole
// list from stale state and silently dropped unrelated bundles.
function writeProfileBundles(mutate) {
  const file = path.join(PROFILE_DIR, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  pkg.dsh = pkg.dsh ?? {};
  pkg.dsh.profile = pkg.dsh.profile ?? {};
  const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles.slice() : [];
  const next = mutate(bundles);
  if (next == null) return false;
  pkg.dsh.profile.bundles = next;
  fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  return true;
}

function packageDir(pkgName) {
  return path.join(PROFILE_DIR, 'node_modules', ...pkgName.split('/'));
}

function isThirdParty(pkgName) {
  if (pkgName.startsWith('@deepseek-ai/')) return false;
  if (pkgName === 'dsh-plugins-scope' || pkgName === 'dsh-plugin-scope' || pkgName === 'dsh-scope-manager' || pkgName === 'dsh-scope-probe') return false;
  return true;
}

// Decide whether a third-party plugin belongs in the per-session list by what
// its own description says it does. Tools / models / modes / prompt injection
// change what the agent can do, so they are session-level. Wallpapers, skins,
// panels, managers and other GUI/service work only make sense globally.
const AGENT_HINTS = [
  'tools', 'tool', '工具', 'model', '模型', 'mode', '模式', 'prompt', '提示词',
  'persona', '人格', 'context', '上下文', 'memory', '记忆', 'skill', '技能',
  'command', '命令', 'agent', '代理', 'workflow', '工作流', 'vision', '图像',
  'image', 'jailbreak', '破甲', 'search', '搜索', 'terminal', '终端', 'remote', '远程',
  'qq', 'bot', '机器人', '伙伴', '对话', '聊天', 'assistant',
];
const GLOBAL_HINTS = [
  'wallpaper', '壁纸', 'theme', '主题', 'skin', '皮肤', 'ui', '界面', 'panel', '面板',
  'sidebar', '侧边栏', 'status bar', '状态栏', 'manager', '管理', 'cleanup', '清理',
  'cookie', 'notification', '通知', 'launcher', '启动器', 'icon', '图标',
  'font', '字体', 'layout', '布局', 'beautify', '美化',
];

function hintHit(text, hint) {
  if (/^[a-z0-9 ]+$/.test(hint)) return new RegExp(`\\b${hint.replace(/ /g, '\\s+')}\\b`).test(text);
  return text.includes(hint);
}

function packageDescription(dir) {
  const chunks = [];
  for (const file of ['package.json', 'dsh-plugin.json']) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      for (const key of ['description', 'title', 'summary']) {
        if (typeof pkg[key] === 'string' && pkg[key].trim()) chunks.push(pkg[key]);
      }
    } catch {
      /* missing file is fine */
    }
  }
  // The manifest description is the plugin's own statement of purpose; a
  // README often mixes install steps, UI screenshots and tool lists, which
  // makes it a poor classifier. Only fall back to it when the manifest says
  // nothing at all.
  if (chunks.length) return chunks.join('\n').toLowerCase();
  try {
    return fs.readFileSync(path.join(dir, 'README.md'), 'utf8').slice(0, 1500).toLowerCase();
  } catch {
    return '';
  }
}

function describeScope(dir) {
  const text = packageDescription(dir);
  if (!text) return { decision: null, category: 'unknown', reason: '没有描述' };
  const agentHits = AGENT_HINTS.filter((word) => hintHit(text, word));
  const globalHits = GLOBAL_HINTS.filter((word) => hintHit(text, word));
  if (agentHits.length)
    return { decision: true, category: 'agent', reason: `描述：${agentHits.slice(0, 3).join(' / ')}` };
  if (globalHits.length)
    return { decision: false, category: 'global', reason: `描述：${globalHits.slice(0, 3).join(' / ')}` };
  return { decision: null, category: 'unknown', reason: '描述未命中，退回检测注册' };
}

// Runtime attribution: plugins such as billion-context register tools from code
// that never contains the public name as a literal. Capture the Node stack at
// registration time and map the nearest third-party package in node_modules to
// the registered tool or section name.
const ATTR_KEY = Symbol.for('dsh.plugin-scopes.attribution');
const STACK_PKG = /[\\/]node_modules[\\/](@[^\\/]+[\\/][^\\/]+|[^\\/]+)[\\/]/;

function attrStore() {
  let store = globalThis[ATTR_KEY];
  if (!store) {
    store = { tools: new Map(), sections: new Map(), contexts: new Map(), version: 0 };
    globalThis[ATTR_KEY] = store;
  }
  return store;
}

function packageFromStack(stack) {
  for (const line of String(stack ?? '').split('\n')) {
    const match = STACK_PKG.exec(line);
    if (!match) continue;
    const name = match[1].replace(/\\/g, '/');
    if (isThirdParty(name)) return name;
  }
  return undefined;
}

function recordRuntime(kind, name) {
  if (!name) return;
  try {
    const pkg = packageFromStack(new Error().stack);
    if (!pkg) return;
    const attr = attrStore();
    let set = attr[kind].get(pkg);
    if (!set) attr[kind].set(pkg, (set = new Set()));
    if (!set.has(String(name))) {
      set.add(String(name));
      attr.version += 1;
    }
  } catch {
    /* attribution is best effort */
  }
}

// Client slots and commands are registered from the plugin's client source. They
// are not visible through the server bundle patch, so scan only their literal
// ids/keys. Dynamic ids are deliberately ignored: a wrong owner is worse than a
// missed hide.
const CLIENT_SLOT_CALL = /(?:slots?\.(?:register|registerFactory|inject)|slots\.register)\s*\(/g;
const COMMAND_CALL = /commands?\.register\s*\(/g;

function literalMap(text) {
  const map = new Map();
  for (const m of text.matchAll(/(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*['"`]([^'"`]{1,180})['"`]/g)) map.set(m[1], m[2]);
  return map;
}

function literalValue(raw, constants) {
  const text = String(raw ?? '').trim();
  const m = /^(?:'([^']*)'|"([^"]*)"|`([^`]*)`|([A-Za-z_$][\w$]*))$/.exec(text);
  if (!m) return undefined;
  const value = m[1] ?? m[2] ?? m[3] ?? constants.get(m[4]);
  return typeof value === 'string' && value.length > 0 && value.length <= 180 ? value : undefined;
}

function clientSlotIds(dir) {
  const out = new Set();
  for (const file of walkSources(dir)) {
    let text;
    try {
      if (fs.statSync(file).size > 2_500_000) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (!/slots?\.(?:register|registerFactory|inject)|slots\.register/.test(text)) continue;
    const constants = literalMap(text);
    for (const call of text.matchAll(CLIENT_SLOT_CALL)) {
      const windowText = text.slice(call.index, call.index + 900);
      let id;
      for (const m of windowText.matchAll(/\b(?:id|key)\s*:\s*([^,}\n]+)/g)) {
        const value = literalValue(m[1], constants);
        if (value) { out.add(value); id ??= value; }
      }
      const cm = /\}\s*,\s*([A-Za-z_$][\w$]*)\s*\)/.exec(windowText);
      if (id && cm && !/^(?:h|React|createElement)$/.test(cm[1])) out.add(`#${id}#${cm[1]}`);
    }
  }
  return [...out].slice(0, 300);
}

function commandNames(dir) {
  const out = new Set();
  for (const file of walkSources(dir)) {
    let text;
    try {
      if (fs.statSync(file).size > 2_500_000) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (!/commands?\.register\s*\(/.test(text)) continue;
    const constants = literalMap(text);
    for (const call of text.matchAll(COMMAND_CALL)) {
      const windowText = text.slice(call.index, call.index + 500);
      for (const m of windowText.matchAll(/\bname\s*:\s*([^,}\n]+)/g)) {
        const value = literalValue(m[1], constants);
        if (value && /^[a-z][a-z0-9:_-]{1,80}$/i.test(value)) out.add(value);
      }
    }
  }
  return [...out].slice(0, 200);
}

// Only a package with a bundle patch can be switched on/off at the loader level.
function isBundlePackage(pkgName) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageDir(pkgName), 'package.json'), 'utf8'));
    return Boolean(pkg.dsh?.bundle?.patch);
  } catch {
    return false;
  }
}

function manifestTools(dir) {
  const out = new Set();
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'dsh-plugin.json'), 'utf8'));
    const c = manifest.contributes ?? {};
    for (const ns of c['x-tool-namespaces'] ?? []) {
      for (const tool of ns.tools ?? []) out.add(ns.publicPrefix ? `${ns.publicPrefix}${tool}` : String(tool));
    }
    for (const comp of c['x-components'] ?? []) {
      for (const tool of comp.tools ?? []) out.add(String(tool));
    }
  } catch {
    /* no manifest */
  }
  return [...out];
}

function walkSources(dir, limit = 400) {
  const files = [];
  const stack = [dir];
  while (stack.length > 0 && files.length < limit) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        stack.push(full);
      } else if (/\.(m?js|cjs|ts|tsx)$/.test(entry.name)) {
        files.push(full);
        if (files.length >= limit) break;
      }
    }
  }
  return files;
}

function packageSlug(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const full = String(pkg.name ?? '');
    const bare = full.replace(/^@[^/]+\//, '').replace(/^dsh-/, '');
    const first = bare.split('-')[0] ?? '';
    const parts = bare
      .split(/[-_/]/)
      .map((part) => part.replace(/[^a-z0-9]/gi, '').toLowerCase())
      .filter((part) => part.length > 2 && !GENERIC_PARTS.has(part));
    return {
      slug: bare.replace(/[^a-z0-9]/gi, '').toLowerCase(),
      first: GENERIC_PARTS.has(first) ? '' : first.replace(/[^a-z0-9]/gi, '').toLowerCase(),
      parts,
    };
  } catch {
    return { slug: '', first: '', parts: [] };
  }
}

function scanSourceTools(dir, observed, baseTools) {
  const { slug, first, parts } = packageSlug(dir);
  const prefixes = [...new Set([slug, first, ...(parts ?? [])])].filter((value) => value && value.length > 2);
  const names = [...observed].filter((n) => {
    if (typeof n !== 'string' || n.length <= 2) return false;
    // Do not use the context-wide tool list as the base set: third-party plugins
    // often register their tools globally (modlens_read_image, remote_*), so those
    // names are in `definitions()` but still belong to the plugin. CORE_TOOLS is
    // the authoritative harness-owned set.
    if (CORE_TOOLS.has(n)) return false;
    const lower = n.toLowerCase();
    return prefixes.some((prefix) => lower === prefix || lower.startsWith(`${prefix}_`));
  });
  if (names.length === 0) return [];
  const hits = new Set();
  let registersTools = false;
  for (const file of walkSources(dir)) {
    let text;
    try {
      if (fs.statSync(file).size > 8_000_000) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (!registersTools && /tools\.register\s*\(|registerTool\s*\(/.test(text)) registersTools = true;
    for (const tool of names) {
      if (hits.has(tool)) continue;
      if (text.includes(`'${tool}'`) || text.includes(`"${tool}"`)) hits.add(tool);
    }
  }
  // Dynamic plugins (billion-context) fetch their tool schemas and register the
  // names at runtime, so no literal exists in the source. If the package clearly
  // registers tools and an observed tool name starts with its slug, claim it.
  // Observed names are real registrations. Prefix matching is deliberate for
  // dynamic plugins: a tool like remote_create_session has no manifest and no
  // source literal, but its prefix still identifies ds-harness-remote.
  if (hits.size === 0 || registersTools) for (const tool of names) hits.add(tool);
  return [...hits];
}

// Prompt sections are the second per-agent capability we can hide: a plugin that
// only injects a system-prompt section has no tools but still shapes every reply.
// The section name is the only stable identity, so collect the names a package
// registers (`systemPrompt.section({ name: ... })`, literals or local constants).
function promptSections(dir) {
  const out = new Set();
  for (const file of walkSources(dir)) {
    let text;
    try {
      if (fs.statSync(file).size > 2_500_000) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (!/systemPrompt\.section\s*\(/.test(text)) continue;
    const constants = new Map();
    for (const match of text.matchAll(/(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*['"]([^'"]+)['"]/g)) {
      constants.set(match[1], match[2]);
    }
    for (const call of text.matchAll(/systemPrompt\.section\s*\(/g)) {
      const windowText = text.slice(call.index, call.index + 400);
      for (const match of windowText.matchAll(/name\s*:\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))/g)) {
        const value = match[1] ?? match[2] ?? constants.get(match[3]);
        if (typeof value === 'string' && value.length > 0 && value.length <= 160) out.add(value);
      }
    }
  }
  return [...out];
}

// Runtime prompt contexts (`systemPrompt.context({ name })`) are the sibling of
// sections: they are computed per request and injected just before the model
// sees the message. The same static name scan applies to them.
function promptContexts(dir) {
  const out = new Set();
  for (const file of walkSources(dir)) {
    let text;
    try {
      if (fs.statSync(file).size > 2_500_000) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (!/systemPrompt\.context\s*\(/.test(text)) continue;
    const constants = new Map();
    for (const match of text.matchAll(/(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*['"]([^'"]+)['"]/g)) {
      constants.set(match[1], match[2]);
    }
    for (const call of text.matchAll(/systemPrompt\.context\s*\(/g)) {
      const windowText = text.slice(call.index, call.index + 400);
      for (const match of windowText.matchAll(/name\s*:\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))/g)) {
        const value = match[1] ?? match[2] ?? constants.get(match[3]);
        if (typeof value === 'string' && value.length > 0 && value.length <= 160) out.add(value);
      }
    }
  }
  return [...out];
}

function slugOf(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/^include:/, '')
    .replace(/^@[^/]+\//, '')
    .replace(/^dsh-/, '')
    .replace(/[^a-z0-9]/g, '');
}

function packageFromSkillPath(p) {
  const m = /[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(String(p ?? ''));
  return m ? m[1].replace(/\\/g, '/') : '';
}

function skillHidden(skill, hidden) {
  try {
    const pkg = packageFromSkillPath(skill?.path ?? skill?.resourceBase?.path);
    if (pkg && matchesHidden(pkg, hidden)) return true;
    if (skill?.provider && matchesHidden(skill.provider, hidden)) return true;
  } catch {
    /* attribution is best effort */
  }
  return false;
}

function matchesHidden(owner, hidden) {
  const ownerSlug = slugOf(owner);
  if (ownerSlug.length < 3) return false;
  for (const key of hidden) {
    const keySlug = slugOf(key);
    if (keySlug.length < 3) continue;
    if (ownerSlug === keySlug || ownerSlug.endsWith(keySlug) || keySlug.endsWith(ownerSlug)) return true;
  }
  return false;
}

function sectionOwnerMap() {
  if (!globalThis[SECTION_OWNERS]) globalThis[SECTION_OWNERS] = new Map();
  return globalThis[SECTION_OWNERS];
}

function contextOwnerMap() {
  if (!globalThis[CONTEXT_OWNERS]) globalThis[CONTEXT_OWNERS] = new Map();
  return globalThis[CONTEXT_OWNERS];
}

function workspaceForCwd(registry, cwd) {
  if (!cwd) return undefined;
  try {
    const rows = registry.list();
    const norm = (p) => path.resolve(String(p)).toLowerCase();
    const target = norm(cwd);
    let best;
    for (const w of rows) {
      const base = norm(w.path);
      if (target !== base && !target.startsWith(base + path.sep)) continue;
      if (!best || base.length > best.length) best = { workspace: w, length: base.length };
    }
    return best?.workspace;
  } catch {
    return undefined;
  }
}

function sessionIdVariants(sessionId) {
  const raw = String(sessionId ?? '');
  const bare = raw.replace(/^session-/, '');
  return new Set([raw, `session-${bare}`, bare]);
}

// The context-menu target may carry the bare uuid while the workspace table
// stores "session-<uuid>" (or the other way around). Membership in
// workspace.sessionIds is authoritative; cwd is only a fallback.
function workspaceForSession(ctx, sessionId) {
  try {
    const variants = sessionIdVariants(sessionId);
    const rows = ctx.workspaceRegistry.list();
    for (const w of rows) {
      if ((w.sessionIds ?? []).some((id) => variants.has(id))) return w;
    }
    let cwd;
    for (const id of variants) {
      try {
        const session = ctx.sessions.get(id);
        cwd = session?.cwd ?? session?.header?.cwd ?? session?.identity?.cwd;
        if (cwd) break;
      } catch {
        /* try the next id shape */
      }
    }
    return workspaceForCwd(ctx.workspaceRegistry, cwd);
  } catch {
    return undefined;
  }
}

function workspaceById(ctx, workspaceId) {
  if (!workspaceId) return undefined;
  try {
    return ctx.workspaceRegistry.list().find((w) => (w.workspaceId ?? w.id) === workspaceId);
  } catch {
    return undefined;
  }
}

function levelValue(map, key) {
  const value = map?.[key];
  return value === 'on' || value === 'off' ? value : 'inherit';
}

// A menu target, an agent id, and a workspace row do not always agree on the
// "session-" prefix. Read through every shape instead of trusting one.
function sessionValue(store, sessionId, key) {
  for (const id of sessionIdVariants(sessionId)) {
    const value = levelValue(store.sessions[id], key);
    if (value !== 'inherit') return value;
  }
  return 'inherit';
}

function canonicalSessionId(ctx, sessionId) {
  const variants = sessionIdVariants(sessionId);
  try {
    for (const w of ctx.workspaceRegistry.list()) {
      for (const id of w.sessionIds ?? []) if (variants.has(id)) return id;
    }
  } catch {
    /* fall through */
  }
  const raw = String(sessionId ?? '');
  return raw.startsWith('session-') ? raw : `session-${raw}`;
}

const sessionHeaderCache = new Map();

// Session#get only knows live agents; a fork that is not open (or an archived
// parent) is only available in its persisted header, so fall back to the log.
function storedSessionHeader(sessionId) {
  const variants = [...sessionIdVariants(sessionId)];
  for (const id of variants) {
    if (sessionHeaderCache.has(String(id))) return sessionHeaderCache.get(String(id));
  }
  let header = null;
  try {
    const root = path.join(dshHome(), 'sessions');
    for (const dir of fs.readdirSync(root)) {
      for (const id of variants) {
        const file = path.join(root, dir, id, 'session.v4.jsonl.zstd');
        if (!fs.existsSync(file)) continue;
        const raw = zlib.zstdDecompressSync
          ? zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8')
          : '';
        const first = raw.split('\n')[0];
        if (first) header = JSON.parse(first);
        break;
      }
      if (header) break;
    }
  } catch {
    header = null;
  }
  for (const id of variants) sessionHeaderCache.set(String(id), header);
  return header;
}

function sessionParentOf(ctx, sessionId) {
  for (const id of sessionIdVariants(sessionId)) {
    let session = null;
    try {
      session = ctx.sessions.get(id);
    } catch {
      /* fall back to the persisted header */
    }
    if (!session) session = storedSessionHeader(id);
    const parent = session?.parentSession
      ?? session?.header?.parentSession
      ?? session?.meta?.parentSession;
    if (parent) return String(parent);
  }
  return null;
}

// A forked session inherits its parent's own override; a subagent inherits the
// session that spawned it. Read the chain instead of copying values, so a later
// change on the parent is still visible to the child.
function sessionValueChain(ctx, store, sessionId, key) {
  const seen = new Set();
  let current = sessionId;
  let depth = 0;
  while (current && depth < 32) {
    const ids = [...sessionIdVariants(current)].filter((id) => !seen.has(String(id)));
    if (ids.length === 0) break;
    for (const id of ids) {
      seen.add(String(id));
      const value = levelValue(store.sessions[id], key);
      if (value !== 'inherit') return { value, source: depth === 0 ? 'own' : 'parent' };
    }
    current = sessionParentOf(ctx, current);
    depth += 1;
  }
  return { value: 'inherit', source: null };
}

// What this session would inherit if its own override were removed. Kept
// separate from sessionValueChain so an explicit child override still shows the
// real parent value in the UI.
function sessionInheritedValue(ctx, store, sessionId, key) {
  const parent = sessionParentOf(ctx, sessionId);
  if (!parent) return 'inherit';
  return sessionValueChain(ctx, store, parent, key).value;
}

function effective(ctx, store, key, workspaceId, sessionId) {
  const session = sessionId ? sessionValueChain(ctx, store, sessionId, key).value : 'inherit';
  if (session !== 'inherit') return session;
  const workspace = workspaceId ? levelValue(store.workspaces[workspaceId], key) : 'inherit';
  if (workspace !== 'inherit') return workspace;
  const global = levelValue(store.global, key);
  return global === 'inherit' ? 'on' : global;
}

function makeService(ctx) {
  const initial = readStore();
  const observed = new Set(initial.observed);
  const cache = new Map();

  function persistObserved() {
    try {
      const store = readStore();
      const merged = new Set([...(store.observed ?? []), ...observed]);
      store.observed = [...merged].sort();
      writeStore(store);
    } catch {
      /* ignore */
    }
  }

  function collectObserved() {
    const before = observed.size;
    const add = (rows) => {
      for (const row of rows ?? []) if (row?.name) observed.add(row.name);
    };
    try {
      add(ctx.tools.definitions());
    } catch {
      /* ignore */
    }
    for (const agent of ctx.agents.list()) {
      // Scoped registrations live on the agent's own ToolsService instance, not the
      // root one; read both so tools like modlens_* / billioncontext_* are observed.
      try {
        add(agent.ctx?.tools?.definitions?.(agent));
      } catch {
        /* ignore */
      }
      try {
        add(ctx.tools.definitions(agent));
      } catch {
        /* ignore */
      }
    }
    if (observed.size !== before) persistObserved();
    cache.clear();
  }

  function baseToolNames() {
    const names = new Set(CORE_TOOLS);
    try {
      for (const row of ctx.tools.definitions()) {
        if (row?.name) names.add(row.name);
      }
    } catch {
      /* ignore */
    }
    return names;
  }

  function buildRows() {
    const { deps, bundles } = profileDeps();
    const base = baseToolNames();
    const store = readStore();
    const names = [...new Set([...deps, ...bundles])].filter(isThirdParty).filter(isBundlePackage);
    const rows = [];
    const claimed = new Set();
    for (const pkg of names) {
      const dir = packageDir(pkg);
      if (!fs.existsSync(dir)) continue;
      const desc = describeScope(dir);
      let tools = manifestTools(dir).filter((tool) => !tool.includes('${') && !base.has(tool));
      if (tools.length === 0 && observed.size > 0) tools = scanSourceTools(dir, observed, base);
      const runtimeTools = attrStore().tools.get(pkg);
      if (runtimeTools?.size) tools = [...new Set([...tools, ...[...runtimeTools.keys()].filter((name) => !CORE_TOOLS.has(name))])];
      // Never let a row claim a core tool: the same name would be hidden for the
      // whole scope and `read`/`glob` would disappear together with the plugin.
      tools = tools.filter((name) => typeof name === 'string' && !CORE_TOOLS.has(name) && !claimed.has(name));
      for (const name of tools) claimed.add(name);
      const staticPrompts = promptSections(dir);
      const runtimeSections = attrStore().sections.get(pkg);
      const prompts = runtimeSections?.size ? [...new Set([...staticPrompts, ...runtimeSections.keys()])] : staticPrompts;
      const staticContexts = promptContexts(dir);
      const runtimeContexts = attrStore().contexts.get(pkg);
      const contexts = runtimeContexts?.size ? [...new Set([...staticContexts, ...runtimeContexts.keys()])] : staticContexts;
      const capability = tools.length > 0 || prompts.length > 0 || contexts.length > 0;
      const scoped = PROTECTED.has(pkg) ? false : (desc.decision ?? capability);
      const axes = [tools.length, prompts.length, contexts.length].filter((count) => count > 0).length;
      const kind = !capability ? 'global' : axes > 1 ? 'mixed' : tools.length > 0 ? 'tools' : prompts.length > 0 ? 'prompt' : 'context';
      rows.push({
        key: pkg,
        name: pkg,
        tools: [...new Set(tools)].sort(),
        promptSections: prompts,
        promptContexts: contexts,
        clientIds: clientSlotIds(dir),
        commands: commandNames(dir),
        kind,
        capability,
        scoped,
        descScope: PROTECTED.has(pkg) ? false : desc.decision,
        category: PROTECTED.has(pkg) ? 'global' : desc.category,
        reason: PROTECTED.has(pkg) ? '基础插件，不参与作用域' : desc.reason,
        protected: PROTECTED.has(pkg),
      });
    }
    // Central attribution pass: observed tool names that no row has claimed yet
    // are matched against every package's name prefixes (longest prefix wins).
    // This covers plugins whose tools do not share the package's first segment
    // (ds-harness-remote -> remote_*) and dynamic registrations, without relying
    // on a per-package source scan.
    const claimedAll = new Set(rows.flatMap((row) => row.tools));
    const infos = rows.map((row) => {
      const dir = packageDir(row.key);
      const { slug, first, parts } = packageSlug(dir);
      const prefixes = [...new Set([slug, first, ...(parts ?? [])])].filter((value) => value && value.length > 2);
      return { row, prefixes };
    });
    for (const name of [...observed].sort((a, b) => b.length - a.length)) {
      if (CORE_TOOLS.has(name) || claimedAll.has(name)) continue;
      const lower = name.toLowerCase();
      let best = null;
      let bestLength = 0;
      for (const { row, prefixes } of infos) {
        for (const prefix of prefixes) {
          if (lower === prefix || lower.startsWith(`${prefix}_`)) {
            if (prefix.length > bestLength) {
              best = row;
              bestLength = prefix.length;
            }
          }
        }
      }
      if (!best) continue;
      if (!best.tools.includes(name)) best.tools.push(name);
      best.tools.sort();
      claimedAll.add(name);
    }
    for (const row of rows) {
      row.capability = row.tools.length > 0 || row.promptSections.length > 0 || (row.promptContexts?.length ?? 0) > 0;
      row.scoped = !row.protected && (row.descScope === true || row.capability);
      const axes = [row.tools.length, row.promptSections.length, row.promptContexts?.length ?? 0].filter((count) => count > 0).length;
      row.kind = !row.capability ? 'global' : axes > 1 ? 'mixed' : row.tools.length > 0 ? 'tools' : row.promptSections.length > 0 ? 'prompt' : 'context';
    }
    rows.sort((a, b) => (a.scoped === b.scoped ? a.name.localeCompare(b.name) : a.scoped ? -1 : 1));
    return rows;
  }

  function rowsCached() {
    const version = attrStore().version;
    if (!cache.has('rows') || cache.get('rowVersion') !== version) {
      cache.set('rows', buildRows());
      cache.set('rowVersion', version);
    }
    return cache.get('rows');
  }

  function workspaceIdForSession(sessionId) {
    const workspace = workspaceForSession(ctx, sessionId);
    return workspace?.workspaceId ?? workspace?.id;
  }

  function hiddenForSession(sessionId, store) {
    const rows = rowsCached();
    const workspaceId = workspaceIdForSession(sessionId);
    const hidden = new Set();
    for (const row of rows) {
      if (!row.capability) continue;
      const value = row.scoped
        ? effective(ctx, store, row.key, workspaceId, sessionId)
        : levelValue(store.global, row.key) === 'inherit'
          ? 'on'
          : levelValue(store.global, row.key);
      if (value === 'off') {
        for (const tool of row.tools) hidden.add(tool);
      }
    }
    return hidden;
  }

  const composePresets = new Map()

  function managedPackagesForSession(sessionId) {
    const store = readStore()
    const managed = new Set(Array.isArray(store.managed) ? store.managed : [])
    if (managed.size === 0) {
      for (const row of rowsCached()) if (row.scoped) managed.add(row.key)
    }
    if (managed.size === 0) return []
    const rows = rowsCached()
    const workspaceId = workspaceIdForSession(sessionId)
    const packages = []
    for (const row of rows) {
      if (!row.scoped || !managed.has(row.key)) continue
      if (effective(ctx, store, row.key, workspaceId, sessionId) !== 'on') continue
      if (profileDeps().bundles.includes(row.key)) continue
      packages.push(row.key)
    }
    return packages
  }

  const profileRequire = createRequire(path.join(PROFILE_DIR, 'package.json'))
  function bundleConfigFor(name) {
    try {
      const dir = packageDir(name)
      const patch = path.join(dir, 'cordis.patch.yml')
      if (!fs.existsSync(patch)) return {}
      const doc = profileRequire('yaml').parse(fs.readFileSync(patch, 'utf8'))
      const entries = []
      for (const item of Array.isArray(doc) ? doc : []) {
        if (Array.isArray(item?.insert)) entries.push(...item.insert)
        if (item?.name === name || item?.id === name) entries.push(item)
      }
      const hit = entries.find((e) => e?.name === name) ?? entries.find((e) => e?.id === name)
      return hit?.config ?? {}
    } catch {
      return {}
    }
  }

  const ISOLATE_SERVICES = { 'dsh-ops': { opsSettings: true } }
  async function presetForPackages(packages) {
    const key = packages.join('|')
    if (composePresets.has(key)) return composePresets.get(key)
    let hash = 5381
    for (let i = 0; i < key.length; i += 1) hash = ((hash * 33) ^ key.charCodeAt(i)) >>> 0
    const id = `scope-managed-${hash.toString(36)}`
    await ctx.agentPresets.register({
      id,
      name: `作用域 ${packages.length} 个`,
      plugins: packages.map((name) => ({ id: `scope:${name}`, name, config: bundleConfigFor(name), ...(ISOLATE_SERVICES[name] ? { isolate: ISOLATE_SERVICES[name] } : {}) })),
    })
    composePresets.set(key, id)
    return id
  }

  function installComposeMount() {
    if (globalThis[COMPOSE_MARK]) return
    const loop = ctx.get('agentLoop')
    if (!loop || typeof loop.initializeAgent !== 'function') return
    globalThis[COMPOSE_MARK] = true
    const original = loop.initializeAgent
    loop.initializeAgent = async function initializeWithScopes(ownerCtx, options = {}) {
      const userSetup = options.setup
      const sessionId = options.session?.id ?? options.sessionId
      return original.call(this, ownerCtx, {
        ...options,
        setup: async (agentCtx, agent) => {
          if (userSetup) await userSetup(agentCtx, agent)
          try {
            const id = agent?.id ?? sessionId
            const canonical = canonicalSessionId(ctx, id)
            const scopeStore = readStore()
            const chosen = scopeStore.presets?.[canonical] ?? scopeStore.defaultPreset
            if (chosen) {
              await ctx.agentPresets.select(agent, chosen)
            } else {
              const packages = managedPackagesForSession(id)
              if (packages.length > 0) {
                const presetId = await presetForPackages(packages)
                await ctx.agentPresets.mount(agentCtx, presetId)
              }
            }
          } catch (error) {
            console.error('[plugin-scopes] compose mount failed:', error)
          }
        },
      })
    }
    ctx.effect(() => () => {
      loop.initializeAgent = original
      delete globalThis[COMPOSE_MARK]
    })
  }

  async function spawnTest({ basePreset, packages } = {}) {
    const sessionId = `session-${randomUUID()}`
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: process.cwd(), origin: 'subagent' },
      setup: async (agentCtx, agent) => {
        if (basePreset) await ctx.agentPresets.select(agent, basePreset)
        if (packages?.length) {
          const presetId = await presetForPackages(packages)
          await ctx.agentPresets.mount(agentCtx, presetId)
        }
      },
    })
    if (basePreset) {
      try { await ctx.agentPresets.select(handle.agent, basePreset) } catch (error) { console.error('[scope] select failed', error) }
    }
    await new Promise((resolve) => setTimeout(resolve, 2500))
    const agent = handle.agent
    const tools = (agent?.ctx?.tools?.definitions(agent) ?? []).map((d) => d.name)
    const composed = (() => {
      try { return ctx.agentPresets.composedPreset(agent.ctx) } catch { return null }
    })()
    await handle.dispose()
    return {
      sessionId,
      composed,
      toolCount: tools.length,
      opsTools: tools.filter((name) => name.startsWith('ops_')).slice(0, 30),
      fishTools: tools.filter((name) => name.startsWith('fish_')),
      sample: tools.slice(0, 12),
    }
  }

  function hiddenPluginsForSession(sessionId, store) {
    const rows = rowsCached();
    const workspaceId = workspaceIdForSession(sessionId);
    const hidden = new Set();
    for (const row of rows) {
      if (!row.capability) continue;
      const value = row.scoped
        ? effective(ctx, store, row.key, workspaceId, sessionId)
        : levelValue(store.global, row.key) === 'inherit'
          ? 'on'
          : levelValue(store.global, row.key);
      if (value === 'off') hidden.add(row.key);
    }
    return hidden;
  }

  // Stream-level plugins (for example request interceptors that never register a
  // tool) still deserve a per-session off switch: their llm/stream listeners are
  // skipped for sessions where the row is off. Only session-scoped rows qualify.
  function hiddenPackagesForSession(sessionId, store) {
    const rows = rowsCached();
    const workspaceId = workspaceIdForSession(sessionId);
    const hidden = new Set();
    for (const row of rows) {
      if (!row.scoped) continue;
      if (effective(ctx, store, row.key, workspaceId, sessionId) === 'off') hidden.add(row.key);
    }
    return hidden;
  }


  function staticSectionOwners(rows) {
    const map = new Map();
    for (const row of rows) {
      for (const section of row.promptSections ?? []) if (!map.has(section)) map.set(section, row.key);
    }
    return map;
  }

  function staticContextOwners(rows) {
    const map = new Map();
    for (const row of rows) {
      for (const name of row.promptContexts ?? []) if (!map.has(name)) map.set(name, row.key);
    }
    return map;
  }

  function hiddenByName() {
    const store = readStore();
    const map = new Map();
    for (const agent of ctx.agents.list()) {
      const id = agent?.id;
      if (!id) continue;
      map.set(id, hiddenForSession(id, store));
    }
    return map;
  }

  function installResolveFilter() {
    // Rewritten on every plugin load so a reloaded fiber never leaves a stale
    // row cache behind the prototype patch.
    globalThis[HIDDEN_HOOK] = (agentId) => hiddenForSession(agentId, readStore());
    globalThis[HIDDEN_PLUGINS_HOOK] = (agentId) => hiddenPluginsForSession(agentId, readStore());
    const proto = Object.getPrototypeOf(ctx.tools);
    if (!proto) return;
    // The register/attribution patch has its own guard: the resolve patch guard
    // may already be set by a previous plugin load in the same process.
    if (!proto[REGISTER_MARK] && typeof proto.register === 'function') {
      Object.defineProperty(proto, REGISTER_MARK, { value: true, enumerable: false });
      const originalRegister = proto.register;
      proto.register = function patchedRegister(definition, options) {
        try {
          recordRuntime('tools', definition?.name);
        } catch {
          /* attribution is best effort */
        }
        return originalRegister.call(this, definition, options);
      };
    }
    if (proto[PATCH_MARK]) return;
    const original = proto.resolve;
    if (typeof original !== 'function') return;
    Object.defineProperty(proto, PATCH_MARK, { value: true, enumerable: false });
    proto.resolve = async function patchedResolve(context) {
      const set = await original.call(this, context);
      const agentId = context?.agent?.id;
      if (!agentId) return set;
      const hidden = globalThis[HIDDEN_HOOK]?.(agentId) ?? new Set();
      if (hidden.size === 0) return set;
      return {
        dispose: () => set.dispose(),
        view(scope) {
          // ToolSet.view() returns a Map of name → definition, not an array.
          const visible = set.view(scope);
          const filtered = new Map();
          for (const [name, definition] of visible) {
            if (!hidden.has(name) && !hidden.has(definition?.name)) filtered.set(name, definition);
          }
          return filtered;
        },
      };
    };
  }

  function commandOwnerMap() {
    if (!globalThis[COMMAND_OWNERS]) globalThis[COMMAND_OWNERS] = new Map();
    return globalThis[COMMAND_OWNERS];
  }

  function commandPackage(name) {
    const key = String(name ?? '').replace(/^\//, '').split(/\s/)[0];
    if (!key) return undefined;
    const dynamic = commandOwnerMap().get(key);
    if (dynamic) return dynamic;
    for (const row of rowsCached()) {
      if ((row.commands ?? []).includes(key)) return row.key;
    }
    return undefined;
  }

  function installCommandFilter() {
    const commands = ctx.get('commands');
    if (!commands || commands[COMMAND_PATCH_MARK]) return;
    Object.defineProperty(commands, COMMAND_PATCH_MARK, { value: true, enumerable: false });
    if (typeof commands.register === 'function') {
      const originalRegister = commands.register;
      commands.register = function registerWithOwner(def, ...rest) {
        try {
          const pkg = packageFromStack(new Error().stack);
          const key = def?.name ?? def?.id;
          if (pkg && key) commandOwnerMap().set(String(key), pkg);
        } catch {
          /* attribution is best effort */
        }
        return originalRegister.call(this, def, ...rest);
      };
    }
    const visible = (name, agent) => {
      const pkg = commandPackage(name);
      if (!pkg) return true;
      const agentId = agent?.id ?? agent?.agent?.id ?? agent;
      if (!agentId) return true;
      return !hiddenPackagesForSession(agentId, readStore()).has(pkg);
    };
    for (const method of ['list', 'find', 'execute']) {
      const original = commands[method];
      if (typeof original !== 'function') continue;
      commands[method] = function filteredCommand(...args) {
        if (method === 'list') {
          const result = original.apply(this, args);
          if (!Array.isArray(result)) return result;
          return result.filter((entry) => visible(entry?.name ?? entry?.id, args[0]));
        }
        const name = method === 'find' ? (args[1] ?? args[0]?.name) : String(args[1] ?? args[0] ?? '').split(/\s/)[0];
        if (!visible(name, args[0])) {
          if (method === 'execute') throw new Error(`命令 ${name} 在当前会话已关闭`);
          return undefined;
        }
        return original.apply(this, args);
      };
    }
  }

  function installSkillFilter() {
    const skills = ctx.get('skills');
    if (!skills) return;
    const proto = Object.getPrototypeOf(skills);
    if (!proto || proto[SKILL_PATCH_MARK]) return;
    const originalList = proto.list;
    const originalGet = proto.get;
    if (typeof originalList !== 'function') return;
    Object.defineProperty(proto, SKILL_PATCH_MARK, { value: true, enumerable: false });

    proto.list = async function patchedSkillList(options = {}) {
      const result = await originalList.call(this, options);
      try {
        const agentId = options?.scope?.id;
        if (!agentId) return result;
        const hidden = hiddenPackagesForSession(agentId, readStore());
        if (!hidden || hidden.size === 0) return result;
        return result.filter((skill) => !skillHidden(skill, hidden));
      } catch {
        return result;
      }
    };

    if (typeof originalGet === 'function') {
      proto.get = async function patchedSkillGet(skillName, options = {}) {
        const result = await originalGet.call(this, skillName, options);
        try {
          const agentId = options?.scope?.id;
          if (agentId && result) {
            const hidden = hiddenPackagesForSession(agentId, readStore());
            if (hidden && hidden.size > 0 && skillHidden(result, hidden)) return undefined;
          }
        } catch {
          /* never break skill lookup */
        }
        return result;
      };
    }
  }

  function installSectionFilter() {
    const proto = Object.getPrototypeOf(ctx.systemPrompt);
    if (!proto) return;
    if (proto[PROMPT_PATCH_MARK]) return;
    const originalSection = proto.section;
    const originalAssemble = proto.assemble;
    if (typeof originalSection !== 'function' || typeof originalAssemble !== 'function') return;
    const originalContext = proto.context;
    Object.defineProperty(proto, PROMPT_PATCH_MARK, { value: true, enumerable: false });

    // Remember which plugin registered which section. Registered sections are the
    // ones that would otherwise reach every agent even when their plugin is off.
    proto.section = function patchedSection(section) {
      try {
        const owner = this?.ctx?.fiber?.entry?.id;
        const pkg = packageFromStack(new Error().stack);
        if (section?.name) {
          if (pkg) {
            sectionOwnerMap().set(String(section.name), `include:${pkg}`);
            recordRuntime('sections', section.name);
          } else if (owner) {
            sectionOwnerMap().set(String(section.name), String(owner));
          }
        }
      } catch {
        /* attribution is best effort */
      }
      return originalSection.call(this, section);
    };

    if (typeof originalContext === 'function') {
      proto.context = function patchedContext(definition) {
        try {
          const owner = this?.ctx?.fiber?.entry?.id;
          const pkg = packageFromStack(new Error().stack);
          if (definition?.name) {
            if (pkg) {
              contextOwnerMap().set(String(definition.name), `include:${pkg}`);
              recordRuntime('contexts', definition.name);
            } else if (owner) {
              contextOwnerMap().set(String(definition.name), String(owner));
            }
          }
        } catch {
          /* attribution is best effort */
        }
        return originalContext.call(this, definition);
      };
    }

    proto.assemble = async function patchedAssemble(context = {}) {
      const assembly = await originalAssemble.call(this, context);
      try {
        const agentId = context?.scope?.id;
        if (!agentId) return assembly;
        const hidden = globalThis[HIDDEN_PLUGINS_HOOK]?.(agentId) ?? new Set();
        if (hidden.size === 0) return assembly;
        const owners = sectionOwnerMap();
        const staticOwners = staticSectionOwners(rowsCached());
        const sections = (assembly.sections ?? []).filter((section) => {
          const owner = owners.get(section.name);
          if (owner && matchesHidden(owner, hidden)) return false;
          const key = staticOwners.get(section.name);
          return !key || !hidden.has(key);
        });
        const contextOwners = contextOwnerMap();
        const staticContexts = staticContextOwners(rowsCached());
        const contexts = (assembly.contexts ?? []).filter((entry) => {
          const owner = contextOwners.get(entry.name);
          if (owner && matchesHidden(owner, hidden)) return false;
          const key = staticContexts.get(entry.name);
          return !key || !hidden.has(key);
        });
        const sectionsChanged = sections.length !== (assembly.sections ?? []).length;
        const contextsChanged = contexts.length !== (assembly.contexts ?? []).length;
        if (!sectionsChanged && !contextsChanged) return assembly;
        return { ...assembly, sections, contexts };
      } catch {
        /* never break prompt assembly */
        return assembly;
      }
    };
  }

  function hookPackage(hook) {
    try {
      const entry = hook?.ctx?.fiber?.entry;
      const name = entry?.options?.name;
      if (typeof name === 'string' && name.length > 0) return name;
      const id = entry?.id;
      if (typeof id === 'string' && id.length > 0) return id.startsWith('include:') ? id.slice(8) : id;
    } catch {
      /* attribution is best effort */
    }
    return '';
  }

  function streamHooks() {
    const events = ctx.events;
    const hooks = events?._hooks?.['llm/stream'] ?? [];
    return hooks.map((hook) => ({
      package: hookPackage(hook),
      entry: hook?.ctx?.fiber?.entry?.id ?? null,
      global: hook?.global === true,
    }));
  }

  function installStreamFilter() {
    const events = ctx.events;
    const proto = events && Object.getPrototypeOf(events);
    if (!proto || typeof proto.waterfall !== 'function') return;
    globalThis[STREAM_HOOK] = (sessionId) => hiddenPackagesForSession(sessionId, readStore());
    if (proto[STREAM_PATCH_MARK]) return;
    Object.defineProperty(proto, STREAM_PATCH_MARK, { value: true, enumerable: false });
    const original = proto.waterfall;
    proto.waterfall = function patchedWaterfall(...args) {
      const thisArg =
        args.length > 0 && (typeof args[0] === 'object' || typeof args[0] === 'function') ? args[0] : null;
      const nameIndex = thisArg ? 1 : 0;
      if (args[nameIndex] !== 'llm/stream') return original.apply(this, args);
      const inner = args[args.length - 1];
      const listenerArgs = args.slice(nameIndex + 1, args.length - 1);
      const options = listenerArgs[0];
      const sessionId = options?.sessionId ?? options?.agent?.id;
      const hidden = sessionId ? (globalThis[STREAM_HOOK]?.(sessionId) ?? new Set()) : new Set();
      const hooks = this._hooks?.['llm/stream'] ?? [];
      if (hidden.size === 0 || hooks.length === 0) return original.apply(this, args);
      const kept = [];
      const skipped = [];
      for (const hook of hooks) {
        const pkg = hookPackage(hook);
        if (pkg && matchesHidden(pkg, hidden)) {
          skipped.push(pkg);
          continue;
        }
        kept.push(hook);
      }
      if (skipped.length === 0) return original.apply(this, args);
      globalThis[STREAM_STATS] = {
        skipped: skipped.length,
        packages: skipped,
        sessionId,
        at: Date.now(),
      };
      let index = 0;
      const dispatch = () => {
        const hook = kept[index++];
        if (!hook) return inner();
        let called = false;
        const next = () => {
          if (called) throw new Error('next() called multiple times');
          called = true;
          return dispatch();
        };
        return Reflect.apply(hook.callback, thisArg, [...listenerArgs, next]);
      };
      return dispatch();
    };
  }

  function composable(key) {
    try {
      return fs.existsSync(path.join(packageDir(key), 'presets'))
    } catch {
      return false
    }
  }

  function stateFor({ workspaceId, sessionId } = {}) {
    const store = readStore();
    const managedSet = new Set(store.managed);
    const sessionWorkspace = sessionId ? workspaceForSession(ctx, sessionId) : undefined;
    const resolvedWorkspaceId = workspaceId ?? (sessionWorkspace?.workspaceId ?? sessionWorkspace?.id);
    const workspaceRecord = workspaceId ? workspaceById(ctx, workspaceId) : sessionWorkspace;
    const rows = rowsCached().map((row) => {
      if (!row.capability && !row.scoped) {
        // Only-global plugins are not stored: their real switch is the profile's
        // bundle selection, so the UI must reflect that instead of a stale value.
        const on = row.protected ? true : profileDeps().bundles.includes(row.key);
        return {
          key: row.key,
          name: row.name,
          scoped: false,
          capability: false,
          kind: 'global',
          category: row.category,
          reason: row.reason,
          protected: row.protected,
          managed: managedSet.has(row.key),
          composable: row.scoped && !composable(row.key),
          tools: row.tools,
          promptSections: [],
          promptContexts: [],
          clientIds: row.clientIds,
          commands: row.commands,
          global: on ? 'on' : 'off',
          workspace: 'inherit',
          session: 'inherit',
          effective: on ? 'on' : 'off',
        };
      }
      const g = levelValue(store.global, row.key);
      const editable = row.scoped;
      const scopedWorkspaceId = resolvedWorkspaceId;
      const w = editable && scopedWorkspaceId ? levelValue(store.workspaces[scopedWorkspaceId], row.key) : 'inherit';
      const s = editable && sessionId ? sessionValue(store, sessionId, row.key) : 'inherit';
      const chain = editable && sessionId
        ? sessionValueChain(ctx, store, sessionId, row.key)
        : { value: 'inherit', source: null };
      const resolved = editable ? effective(ctx, store, row.key, scopedWorkspaceId, sessionId) : g === 'inherit' ? 'on' : g;
      const globalEffective = g === 'inherit' ? 'on' : g;
      const workspaceEffective = w === 'inherit' ? globalEffective : w;
      // When a fork inherits a parent-session override, the "previous level"
      // shown in the UI is that parent value; otherwise it remains the workspace.
      const sessionParentValue = editable && sessionId
        ? sessionInheritedValue(ctx, store, sessionId, row.key)
        : 'inherit';
      const sessionEffective = chain.value === 'inherit' ? workspaceEffective : chain.value;
      const sessionSource = s !== 'inherit' ? 'own' : (chain.source === 'parent' ? 'parent' : 'workspace');
      const parent = editable
        ? (sessionId
          ? (sessionParentValue !== 'inherit' ? sessionParentValue : workspaceEffective)
          : workspaceId ? globalEffective : undefined)
        : undefined;
      return {
        key: row.key,
        name: row.name,
        scoped: row.scoped,
        capability: row.capability,
        kind: row.kind,
        category: row.category,
        reason: row.reason,
        protected: row.protected,
        managed: managedSet.has(row.key),
        composable: row.scoped && !composable(row.key),
        tools: row.tools,
        promptSections: row.promptSections,
        promptContexts: row.promptContexts ?? [],
        clientIds: row.clientIds,
        commands: row.commands,
        global: g === 'inherit' ? 'on' : g,
        workspace: w,
        session: s,
        sessionEffective,
        sessionSource,
        sessionParentValue,
        parent,
        effective: resolved,
      };
    });
    let workspaces = [];
    try {
      workspaces = ctx.workspaceRegistry.list().map((w) => ({
        id: w.workspaceId ?? w.id,
        title: w.title,
        path: w.path,
      }));
    } catch {
      /* ignore */
    }
    return {
      preset: sessionId ? (store.presets?.[canonicalSessionId(ctx, sessionId)] ?? null) : null,
      defaultPreset: store.defaultPreset ?? null,
      rows,
      workspaces,
      managed: store.managed,
      storage: storageFile(),
      build: 'v10',
      sessionId: sessionId ?? null,
      workspaceId: resolvedWorkspaceId ?? null,
      workspaceTitle: workspaceRecord?.title ?? null,
      inheritFrom: sessionId ? 'workspace' : workspaceId ? 'global' : null,
    };
  }

  async function setValue({ level, id, key, value }) {
    const store = readStore();
    const clean = value === 'on' || value === 'off' ? value : null;
    const row = rowsCached().find((r) => r.key === key);
    if (!row) throw new Error(`未知插件条目 ${key}`);
    if (row.protected && clean === 'off')
      throw new Error(`${key} 是基础插件，关掉会导致界面或启动失败，已禁止关闭`);
    if (!row.capability && !row.scoped) {
      if (level !== 'global') throw new Error('仅全局插件只能在全局层切换');
      if (clean === null) throw new Error('仅全局插件只有开/关');
      const bundles = profileDeps().bundles;
      const present = bundles.includes(key);
      if (clean === 'on') {
        if (present) return { ...stateFor({}), application: 'applied' };
        if (!fs.existsSync(packageDir(key)))
          throw new Error(`${key} 的包不在 profile 的 node_modules 里，先安装再启用`);
        const changed = writeProfileBundles((list) => {
          if (list.includes(key)) return null;
          const at = list.indexOf('@deepseek-ai/dsh-web-app');
          if (at >= 0) list.splice(at + 1, 0, key);
          else list.push(key);
          return list;
        });
        cache.delete('rows');
        return { ...stateFor({}), application: changed ? 'restart-required' : 'applied' };
      }
      if (!present) return { ...stateFor({}), application: 'applied' };
      const changed = writeProfileBundles((list) => {
        const at = list.indexOf(key);
        if (at < 0) return null;
        list.splice(at, 1);
        return list;
      });
      cache.delete('rows');
      return { ...stateFor({}), application: changed ? 'restart-required' : 'applied' };
    }
    if (!row.scoped && level !== 'global')
      throw new Error(`${key} 已标记为“仅全局”，只能在全局层切换；如需按会话控制，先把类型改回“会话级”`);
    if (level === 'global') {
      if (clean === null) delete store.global[key];
      else store.global[key] = clean;
    } else if (level === 'workspace' && id) {
      store.workspaces[id] = store.workspaces[id] ?? {};
      if (clean === null) delete store.workspaces[id][key];
      else store.workspaces[id][key] = clean;
    } else if (level === 'session' && id) {
      const sid = canonicalSessionId(ctx, id);
      store.sessions[sid] = store.sessions[sid] ?? {};
      if (clean === null) delete store.sessions[sid][key];
      else store.sessions[sid][key] = clean;
    } else {
      throw new Error(`invalid scope ${level}`);
    }
    writeStore(store);
    cache.delete('rows');
    return stateFor({ workspaceId: level === 'workspace' ? id : undefined, sessionId: level === 'session' ? id : undefined });
  }

  // Evidence for the UI's "self-check": compare the raw tool list of a live
  // agent with the view resolve() actually hands to the model.
  async function skillListFor(sessionId) {
    const skills = ctx.get('skills');
    if (!skills) return { available: false, skills: [] };
    const agent = sessionId ? ctx.agents.get(sessionId) : undefined;
    const list = await skills.list({ scope: agent ?? ctx, cwd: process.env.DSH_HOME });
    return {
      available: true,
      skills: list.map((s) => ({ name: s.name, provider: s.provider, path: s.path ?? null })),
    };
  }

  async function debugState(sessionId) {
    const store = readStore();
    const hidden = sessionId ? [...hiddenForSession(sessionId, store)] : [];
    const agents = [];
    for (const agent of ctx.agents.list()) {
      if (sessionId) {
        const variants = sessionIdVariants(sessionId);
        if (agent.id !== sessionId && !variants.has(agent.id)) continue;
      }
      let raw = [];
      let visible = [];
      let resolveError;
      try {
        raw = ctx.tools.definitions(agent).map((d) => d?.name).filter(Boolean);
      } catch {
        /* ignore */
      }
      try {
        const modelSelection = agent.options?.provider
          ? { provider: agent.options.provider, model: agent.options.model }
          : undefined;
        const set = await ctx.tools.resolve({ agent, modelSelection, signal: new AbortController().signal });
        visible = [...(set?.view?.(agent)?.keys?.() ?? [])];
        try { set?.dispose?.(); } catch { /* ignore */ }
      } catch (error) {
        resolveError = String(error?.message ?? error);
      }
      const agentHidden = [...hiddenForSession(agent.id, store)];
      const expected = raw.filter((name) => !agentHidden.includes(name));
      let fallback = false;
      if (visible.length === 0 && resolveError) {
        visible = expected;
        fallback = true;
      }
      agents.push({
        agentId: agent.id,
        rawCount: raw.length,
        visibleCount: visible.length,
        expectedVisibleCount: expected.length,
        fallback,
        hiddenInAgent: agentHidden.filter((name) => raw.includes(name)),
        opsRaw: raw.includes('ops_read_docx'),
        opsVisible: visible.includes('ops_read_docx'),
        resolveError,
      });
    }
    return { sessionId: sessionId ?? null, hidden, agents, storage: storageFile() };
  }

  function debugPkg(key) {
    const dir = packageDir(key);
    const base = baseToolNames();
    return {
      key,
      dir,
      exists: fs.existsSync(dir),
      observed: observed.size,
      sample: [...observed].filter((name) => name.startsWith('remote') || name.startsWith('modlens')).slice(0, 20),
      prefixes: packageSlug(dir),
      manifest: manifestTools(dir),
      scan: scanSourceTools(dir, observed, base),
      runtime: [...(attrStore().tools.get(key)?.keys() ?? [])],
      row: rowsCached().find((row) => row.key === key) ?? null,
    };
  }

  async function setManaged({ key, on }) {
    const row = rowsCached().find((item) => item.key === key)
    if (!row) throw new Error(`unknown plugin ${key}`)
    if (!row.scoped) throw new Error(`${key} 是仅全局插件，不走会话托管`)
    if (row.protected) throw new Error(`${key} 是基础插件，不能托管，关掉会导致界面或启动失败`)
    if (!row.capability) throw new Error(`${key} 没有检测到可挂载的 agent 能力（工具/提示词/上下文），不能托管`)
    if (composable(key)) throw new Error(`${key} 直接发布 preset，按过滤生效；不支持托管加载`)
    const store = readStore()
    const managed = new Set(store.managed)
    if (on) managed.add(key)
    else managed.delete(key)
    store.managed = [...managed]
    writeStore(store)
    let application = null
    let entryId = null
    const manager = ctx.get('pluginManager')
    if (manager) {
      try {
        const plugins = await manager.listPlugins()
        const slug = key.replace(/^@[^/]+\//, '').replace(/^dsh-/, '')
        const hit = plugins.find((plugin) => plugin?.moduleName === key)
          ?? plugins.find((plugin) => plugin?.moduleName === `dsh-${key}`)
          ?? plugins.find((plugin) => plugin?.patchId === key || plugin?.patchId === slug)
          ?? plugins.find((plugin) => {
            const id = String(plugin?.entryId ?? '')
            return id.endsWith(`:${key}`) || id.endsWith(`:${slug}`)
          })
        entryId = hit?.entryId ?? null
      } catch (error) {
        throw new Error(`托管切换失败：无法读取插件清单（${error?.message ?? error}）`)
      }
      if (entryId && typeof manager.setPluginEnabled === 'function') {
        const result = await manager.setPluginEnabled(entryId, !on)
        application = result?.application ?? null
      } else if (typeof manager.setBundleEnabled === 'function' && isBundlePackage(packageDir(key))) {
        const result = await manager.setBundleEnabled(key, !on)
        application = result?.application ?? null
      }
    }
    return { managed: store.managed, application, restartRequired: application === 'restart-required' }
  }


  async function probeCompose(sessionId) {
    const packages = managedPackagesForSession(sessionId);
    let preset = null, error = null;
    try { preset = await presetForPackages(packages); } catch (e) { error = String(e?.message ?? e); }
    return { sessionId, packages, preset, error, managed: readStore().managed };
  }

  async function probeAgents() {
    const svc = ctx.agents;
    const list = await (svc.list?.() ?? svc.all?.() ?? []);
    const agents = Array.isArray(list) ? list : (list?.agents ?? []);
    const out = [];
    for (const agent of agents.slice(0, 6)) {
      try {
        const sp = agent.ctx.systemPrompt ?? ctx.get("systemPrompt");
        const sym = Object.getOwnPropertySymbols(agent.ctx).find((x) => x.description === "dsh.scope");
        const scope = sym ? agent.ctx[sym] : undefined;
        const asm = await sp.assemble({ agent, scope });
        out.push({ id: agent.id, sections: (asm?.sections ?? []).map((x) => x.name), contexts: (asm?.contexts ?? []).map((x) => x.name) });
      } catch (e) { out.push({ id: agent.id, error: String(e?.message ?? e) }); }
    }
    return { agents: out };
  }

  async function probePresetMount() {
    const presetId = `probe-persona-${randomUUID().slice(0, 8)}`;
    await ctx.agentPresets.register({
      id: presetId,
      name: "probe persona",
      plugins: [{ id: `scope:dsh-persona-dafeiyu`, name: "dsh-persona-dafeiyu", config: bundleConfigFor("dsh-persona-dafeiyu") }],
    });
    const sid = `session-${randomUUID()}`;
    const h = await ctx.agents.create({
      sessionId: sid,
      meta: { cwd: process.cwd(), origin: "subagent" },
      setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, presetId); },
    });
    await new Promise((r) => setTimeout(r, 400));
    const sp = h.agent.ctx.systemPrompt ?? ctx.get("systemPrompt");
    const sym = Object.getOwnPropertySymbols(h.agent.ctx).find((x) => x.description === "dsh.scope");
    const scope = sym ? h.agent.ctx[sym] : undefined;
    const asm = await sp.assemble({ agent: h.agent, scope });
    const out = { presetId, sections: (asm?.sections ?? []).map((x) => x.name).filter((n) => n.includes("dafeiyu")) };
    await h.dispose();
    return out;
  }

  async function probeAgentMount() {
    const mk = () => ctx.agents.create({ sessionId: `session-${randomUUID()}`, meta: { cwd: process.cwd(), origin: "subagent" } });
    const ha = await mk();
    const hb = await mk();
    const fiber = await ha.agent.ctx.plugin({
      inject: ["tools"],
      apply(scoped) {
        scoped.tools.register({
          name: "scope_probe_marker",
          description: "scope probe marker",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          output: { schema: { type: "object" }, render: () => [{ type: "text", text: "probe" }] },
          execute: async () => ({ ok: true }),
        });
        scoped.systemPrompt.section({
          name: "scope_probe_prompt",
          order: 999,
          interpolate: false,
          text: () => "SCOPE_PROBE_PROMPT",
        });
      },
    });
    await new Promise((r) => setTimeout(r, 300));
    const names = (agent) => (agent.ctx.tools.definitions(agent) ?? []).map((d) => d.name);
    const out = { a: names(ha.agent).filter((n) => n === "scope_probe_marker"), b: names(hb.agent).filter((n) => n === "scope_probe_marker") };
    try {
      const sp = ha.agent.ctx.systemPrompt ?? ctx.get("systemPrompt");
      let scope;
      try { scope = ha.agent.ctx.get("scope"); out.scopeSvc = typeof scope; } catch (e) { out.scopeErr = String(e?.message ?? e); }
      try { scope = scope ?? ha.agent.ctx.scope; } catch (e) { out.scopePropErr = String(e?.message ?? e); }
      try { const sym = Object.getOwnPropertySymbols(ha.agent.ctx).find((x) => x.description === "dsh.scope"); if (sym) { scope = ha.agent.ctx[sym]; out.scopeSym = String(scope); } } catch (e) { out.scopeSymErr = String(e?.message ?? e); }
      out.scope = typeof scope === "string" ? scope : (scope?.id ?? null);
      const asm = await sp.assemble({ agent: ha.agent, scope });
      out.aPrompt = (asm?.sections ?? []).map((x) => x.name).filter((n) => n.includes("scope_probe"));
      try {
        const persona = await import("file:///C:/Users/win11/.dsh/profiles/webtest2/node_modules/dsh-persona-dafeiyu/lib/index.js");
        await ha.agent.ctx.plugin(persona);
        await new Promise((r) => setTimeout(r, 200));
        const asm2 = await sp.assemble({ agent: ha.agent, scope });
        out.aPrompt2 = (asm2?.sections ?? []).map((x) => x.name).filter((n) => n.includes("dafeiyu") || n.includes("scope_probe"));
        const symB = Object.getOwnPropertySymbols(hb.agent.ctx).find((x) => x.description === "dsh.scope");
        const scopeB = symB ? hb.agent.ctx[symB] : undefined;
        const spB = hb.agent.ctx.systemPrompt ?? ctx.get("systemPrompt");
        const asmB = await spB.assemble({ agent: hb.agent, scope: scopeB });
        out.bPrompt2 = (asmB?.sections ?? []).map((x) => x.name).filter((n) => n.includes("dafeiyu") || n.includes("scope_probe"));
      } catch (e) { out.personaErr = String(e?.message ?? e); }
    } catch (e) { out.promptError = String(e?.message ?? e); }
    await fiber.dispose();
    await ha.dispose();
    await hb.dispose();
    return out;
  }

  async function handleRequest({ op, level, id, key, value, workspaceId, sessionId, preset, packages }) {
    if (op === 'probe-mount' && process.env.DSH_SCOPE_PROBE === '1') return probeAgentMount();
    if (op === 'probe-preset' && process.env.DSH_SCOPE_PROBE === '1') return probePresetMount();
    if (op === 'probe-agents' && process.env.DSH_SCOPE_PROBE === '1') return probeAgents();
    if (op === 'probe-compose' && process.env.DSH_SCOPE_PROBE === '1') return probeCompose(sessionId);
    if (op === 'probe-hooks' && process.env.DSH_SCOPE_PROBE === '1') { const loop = ctx.get('agentLoop'); return { loop: !!loop, compose: !!globalThis[Symbol.for('dsh.plugin-scopes.compose-mount-v1')], fn: loop ? String(loop.initializeAgent).slice(0,120) : null, presets: (await ctx.agentPresets.list()).map((x)=>x.id) }; }
    if (op === 'state') return stateFor({ workspaceId, sessionId });
    if (op === 'skills') return skillListFor(sessionId);
    if (op === 'debug') return debugState(sessionId);
    if (op === 'debugpkg') return debugPkg(key);
    if (op === 'set') return setValue({ level, id, key, value });
    if (op === 'hooks') {
      return { hooks: streamHooks(), stats: globalThis[STREAM_STATS] ?? null };
    }
    if (op === 'manage') {
      return setManaged({ key, on: value === 'on' });
    }
    if (op === 'manager-debug') {
      const manager = ctx.get('pluginManager');
      if (!manager) return { manager: false };
      const plugins = await manager.listPlugins();
      const slug = String(key ?? '').replace(/^@[^/]+\//, '').replace(/^dsh-/, '');
      const matches = plugins
        .filter((plugin) => plugin?.moduleName === key
          || plugin?.moduleName === `dsh-${key}`
          || plugin?.patchId === key
          || plugin?.patchId === slug
          || String(plugin?.entryId ?? '').endsWith(`:${key}`)
          || String(plugin?.entryId ?? '').endsWith(`:${slug}`))
        .map((plugin) => ({
          entryId: String(plugin.entryId),
          moduleName: plugin.moduleName,
          patchId: plugin.patchId,
          enabled: plugin.enabled,
          readOnlyReason: plugin.readOnlyReason,
        }));
      return { manager: true, key, count: plugins.length, matches };
    }
    if (op === 'set-default-preset') {
      const store2 = readStore()
      store2.defaultPreset = preset || null
      writeStore(store2)
      return { ...stateFor({}), defaultPreset: store2.defaultPreset }
    }
    if (op === 'set-preset') {
      const store2 = readStore()
      const sid = canonicalSessionId(ctx, id ?? sessionId)
      if (!preset) delete store2.presets?.[sid]
      else { if (!store2.presets) store2.presets = {}; store2.presets[sid] = preset }
      writeStore(store2)
      return { ...stateFor({ sessionId: sid }), sessionId: sid, preset: preset ?? null }
    }
    if (op === 'preset-inventory') {
      return { inventory: await ctx.agentPresets.compositionInventory() };
    }
    if (op === 'presets') {
      const listed = await ctx.agentPresets.list();
      const presets = Array.isArray(listed) ? listed : (listed?.presets ?? []);
      return { presets: presets.map((preset) => preset.id ?? preset) };
    }
    if (op === 'spawn') {
      return spawnTest({ basePreset: preset, packages });
    }
    if (op === 'refresh') {
      cache.clear();
      collectObserved();
      return stateFor({ workspaceId, sessionId });
    }
    throw new Error(`unknown op ${op}`);
  }

  return { collectObserved, rowsCached, stateFor, setValue, handleRequest, hiddenByName, installResolveFilter, installSectionFilter, installSkillFilter, installStreamFilter, installCommandFilter, installComposeMount };
}

export function apply(ctx) {
  // Emergency kill switch: a broken manager must never keep the harness from booting.
  if (process.env.DSH_SCOPE_DISABLE === '1') return;
  const service = makeService(ctx);
  try {
    service.installResolveFilter();
  } catch {
    /* keep the plugin usable even if tool filtering cannot be installed */
  }
  try {
    service.installSectionFilter();
  } catch {
    /* keep the plugin usable even if prompt filtering cannot be installed */
  }
  try {
    service.installSkillFilter();
  } catch {
    /* keep the plugin usable even if skill filtering cannot be installed */
  }
  try {
    service.installStreamFilter();
  } catch {
    /* keep the plugin usable even if llm/stream filtering cannot be installed */
  }
  try {
    service.installCommandFilter();
  } catch {
    /* command filtering is best effort */
  }
  try {
    service.installComposeMount();
  } catch {
    /* keep the plugin usable even if composition mount cannot be installed */
  }
  try {
    service.collectObserved();
  } catch {
    /* the live agents may not be readable yet; agent/created retries */
  }

  ctx.effect(() => {
    const off = ctx.on('agent/created', () => {
      service.collectObserved();
    });
    return off;
  }, 'plugin-scopes: observe agents');

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: API_PATH,
      handler: (req, res) => {
        // 0.2.2 has no host admission fence for this route. A custom header cannot
        // be set cross-origin without a CORS preflight, and the preflight is not
        // answered here, so a random web page cannot submit scope changes.
        const uiHeader = req.headers['x-dsh-scope-ui'];
        const origin = req.headers.origin;
        if (req.method !== 'POST' || uiHeader !== '1') {
          res.statusCode = 403;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
          return;
        }
        if (origin) {
          try {
            if (new URL(origin).host !== req.headers.host) {
              res.statusCode = 403;
              res.setHeader('content-type', 'application/json; charset=utf-8');
              res.end(JSON.stringify({ ok: false, error: 'forbidden origin' }));
              return;
            }
          } catch {
            res.statusCode = 403;
            res.end(JSON.stringify({ ok: false, error: 'forbidden origin' }));
            return;
          }
        }
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          let payload = {};
          try {
            payload = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
          } catch {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'invalid json' }));
            return;
          }
          Promise.resolve()
            .then(() => service.handleRequest(payload))
            .then((data) => {
              res.statusCode = 200;
              res.setHeader('content-type', 'application/json; charset=utf-8');
              res.end(JSON.stringify({ ok: true, data }));
            })
            .catch((error) => {
              res.statusCode = 500;
              res.setHeader('content-type', 'application/json; charset=utf-8');
              res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
            });
        });
      },
    });
    return dispose;
  }, 'plugin-scopes: web api');

  ctx.tools.register({
    name: 'plugin_scope',
    description: 'Inspect or change third-party plugin scope (global / workspace / session inheritance).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['state', 'set', 'refresh', 'hooks', 'presets', 'spawn', 'skills'] },
        level: { type: 'string', enum: ['global', 'workspace', 'session'] },
        id: { type: 'string' },
        key: { type: 'string' },
        value: { type: 'string', enum: ['on', 'off', 'inherit'] },
        sessionId: { type: 'string' },
        workspaceId: { type: 'string' },
        preset: { type: 'string' },
        packages: { type: 'array', items: { type: 'string' } },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          data: { type: 'object' },
        },
        required: ['ok'],
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const { action, ...rest } = args ?? {};
      const data = await service.handleRequest({ ...rest, op: action });
      return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
    },
  });
}
