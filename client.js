window.__ModuleLoader__.load({
  id: 'dsh-plugins-scope',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback } = React;

    const API = '/plugin-scopes/api';

    async function call(payload) {
      const response = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await response.json();
      if (!body.ok) throw new Error(body.error ?? 'scope api failed');
      return body.data;
    }

    function ClientUiHider({ sessionId }) {
      useEffect(() => {
        if (!sessionId) return undefined;
        let disposed = false;
        const sync = async () => {
          try {
            const state = await call({ op: 'state', sessionId });
            if (disposed) return;
            const hidden = [];
            const idToPackage = new Map();
            for (const row of (state?.rows ?? [])) {
              for (const id of (row?.clientIds ?? [])) {
                if (typeof id === 'string' && id) idToPackage.set(id, row.key);
              }
              if (row?.effective !== 'off') continue;
              if (!row?.protected) hidden.push(row.key);
            }
            scopeIdToPackage = idToPackage;
            publishScopeHidden(hidden);
          } catch {
            // Fail open: an unavailable scope API must never remove plugin UI.
          }
        };
        sync();
        const timer = setInterval(sync, 1500);
        window.addEventListener('dsh-plugin-scope-changed', sync);
        return () => {
          disposed = true;
          clearInterval(timer);
          window.removeEventListener('dsh-plugin-scope-changed', sync);
        };
      }, [sessionId]);
      return null;
    }

    // One generic layer for every React slot registration. The scope API works on
    // package names; slot registrations expose either `key` (the package id) or an
    // `id` derived from the package slug. Wrapping the component lets React
    // re-render when the hidden set changes instead of relying on per-plugin CSS.
    const scopeHidden = new Set();
    const scopeHiddenListeners = new Set();
    let scopeIdToPackage = new Map();

    function publishScopeHidden(packages) {
      const next = new Set((packages ?? []).filter((value) => typeof value === 'string' && value.length > 0));
      if (next.size === scopeHidden.size && [...next].every((value) => scopeHidden.has(value))) return;
      scopeHidden.clear();
      for (const value of next) scopeHidden.add(value);
      for (const listener of [...scopeHiddenListeners]) {
        try { listener(); } catch { /* ignore one bad slot */ }
      }
    }


    function slotOwnedBy(options, pkg) {
      const key = typeof options?.key === 'string' ? options.key : '';
      const id = typeof options?.id === 'string' ? options.id : '';
      if (key === pkg || key.startsWith(`${pkg}/`) || key.startsWith(`${pkg}:`)) return true;
      if (id && scopeIdToPackage.get(id) === pkg) return true;
      const slug = pkg.replace(/^@[^/]+\//, '').replace(/^dsh-/, '');
      return id === slug || id.startsWith(`${slug}-`) || id.startsWith(`${slug}:`) || id.startsWith(`${slug}.`);
    }

    function slotIsHidden(options) {
      for (const pkg of scopeHidden) {
        if (pkg === 'dsh-plugins-scope') continue;
        if (slotOwnedBy(options, pkg)) return true;
      }
      return false;
    }

    function ScopeSlotGuard({ options, Component, ...props }) {
      const hidden = React.useSyncExternalStore(
        (listener) => {
          scopeHiddenListeners.add(listener);
          return () => scopeHiddenListeners.delete(listener);
        },
        () => slotIsHidden(options),
        () => false,
      );
      return hidden ? null : h(Component, props);
    }

    function installSlotScopeGuard(ctx) {
      const slots = ctx.slots;
      if (slots === undefined || slots.__dshScopeGuard === true) return;
      const register = slots.register;
      if (typeof register !== 'function') return;
      const wrap = (options, component) => {
        return typeof component === 'function'
          ? function ScopedSlot(props) {
            return h(ScopeSlotGuard, { ...props, options, Component: component });
          }
          : component;
      };
      slots.register = function registerScoped(options, component) {
        return register.call(slots, options, wrap(options, component));
      };
      const registerFactory = slots.registerFactory;
      if (typeof registerFactory === 'function') {
        slots.registerFactory = function registerFactoryScoped(options, component) {
          return registerFactory.call(slots, options, wrap(options, component));
        };
      }
      // Entries registered before this plugin loaded (persona/composer controls are
      // mounted early) never pass through the wrapper above. Wrap them lazily at the
      // renderer's read boundary instead of keeping a per-plugin selector table.
      const core = slots._core;
      if (core && typeof core.entriesOfSlot === 'function' && core.__dshScopeReadGuard !== true) {
        const entriesOfSlot = core.entriesOfSlot.bind(core);
        core.entriesOfSlot = function scopedEntriesOfSlot(key) {
          const entries = entriesOfSlot(key);
          if (!Array.isArray(entries)) return entries;
          return entries.map((entry) => {
            if (!entry || entry.__dshScopeWrapped === true) return entry;
            const Component = entry.component;
            if (Component === null || Component === undefined) return entry;
            const wrapped = function ScopedExistingSlot(props) {
              return h(ScopeSlotGuard, { ...props, options: entry.options, Component });
            };
            try {
              entry.component = wrapped;
              entry.__dshScopeWrapped = true;
              return entry;
            } catch {
              return { ...entry, component: wrapped, __dshScopeWrapped: true };
            }
          });
        };
        Object.defineProperty(core, '__dshScopeReadGuard', { value: true, enumerable: false });
      }
      Object.defineProperty(slots, '__dshScopeGuard', { value: true, enumerable: false });
    }

    function installContextMenuGuard(ctx) {
      const menus = ctx.contextMenus;
      if (menus === undefined || menus.__dshScopeGuard === true) return;
      const register = menus.register;
      if (typeof register !== 'function') return;
      menus.register = function registerScopedMenu(options) {
        const resolve = options?.resolve;
        if (typeof resolve !== 'function') return register.call(menus, options);
        return register.call(menus, {
          ...options,
          resolve: async (...args) => {
            const items = await resolve(...args);
            if (!Array.isArray(items)) return items;
            return items.filter((item) => !slotIsHidden({ key: item?.key, id: item?.id }));
          },
        });
      };
      Object.defineProperty(menus, '__dshScopeGuard', { value: true, enumerable: false });
    }

    const LABEL = { on: '开', off: '关' };
    const COLOR = {
      on: 'var(--dsw-alias-state-success-primary)',
      off: 'var(--dsw-alias-state-error-primary)',
    };

    const theme = {
      border: '1px solid var(--dsw-alias-border-l1)',
      strongBorder: '1px solid var(--dsw-alias-border-l2)',
      muted: 'var(--dsw-alias-label-secondary)',
      faint: 'var(--dsw-alias-label-tertiary)',
      text: 'var(--dsw-alias-label-primary)',
      surface: 'var(--dsw-alias-bg-layer-1)',
      raised: 'var(--dsw-alias-bg-layer-2)',
      overlay: 'var(--dsw-alias-bg-overlay)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      brand: 'var(--dsw-alias-brand-primary)',
    };

    function sourceOf(row, level) {
      if (!row.scoped) return '全局';
      if (level === 'session') {
        if (row.sessionSource === 'own') return '本会话';
        if (row.sessionSource === 'parent') return '父会话';
        if (row.session === 'on' || row.session === 'off') return '本会话';
      }
      if (row.workspace === 'on' || row.workspace === 'off') return '工作区';
      return '全局';
    }

    function capabilityText(row) {
      const parts = [];
      if (row.tools?.length) parts.push(`${row.tools.length} 个工具`);
      if (row.promptSections?.length) parts.push(`${row.promptSections.length} 段提示词`);
      if (row.promptContexts?.length) parts.push(`${row.promptContexts.length} 段上下文`);
      if (parts.length) return parts.join(' + ');
      if (row.scoped && row.category === 'agent') return '请求拦截';
      return row.scoped ? '暂无可隐藏能力' : '无 agent 能力';
    }

    function reasonText(row) {
      if (row.reason) return row.reason;
      return row.scoped ? '按注册能力判定' : '仅提供界面或后台服务';
    }

    function ScopeBadge({ row }) {
      const scoped = !!row.scoped;
      return h('span', {
        style: {
          flex: '0 0 auto',
          fontSize: '10px',
          lineHeight: '16px',
          padding: '0 6px',
          borderRadius: '999px',
          border: scoped
            ? '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, transparent)'
            : theme.border,
          color: scoped ? theme.brand : theme.faint,
          background: scoped
            ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)'
            : 'transparent',
        },
      }, scoped ? '会话级' : '仅全局');
    }

    function StatusDot({ value }) {
      const on = value === 'on';
      return h('span', {
        style: {
          display: 'inline-block', width: '7px', height: '7px', borderRadius: '50%',
          background: on ? COLOR.on : COLOR.off, flex: '0 0 auto',
        },
      });
    }

    function localValue(row, level) {
      if (level === 'session') return row.session;
      if (level === 'workspace') return row.workspace;
      return row.global;
    }

    function isExplicit(value) {
      return value === 'on' || value === 'off';
    }

    function parentName(row, level) {
      if (level === 'session') return row.sessionSource === 'parent' ? '父会话' : '工作区';
      return '全局';
    }

    function parentValue(row, level) {
      if (level === 'session') {
        return row.sessionSource === 'parent' ? row.sessionEffective : row.parent;
      }
      return row.global;
    }

    // Copy of the shipped two-state switch: a 36x20 pill with a 14px knob.
    function Switch({ checked, disabled, label, hint, onChange }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        title: hint || label,
        disabled: !!disabled,
        onClick: () => onChange(!checked),
        style: {
          width: '36px',
          height: '20px',
          flex: 'none',
          padding: 0,
          border: checked ? '1px solid transparent' : '1px solid var(--dsw-alias-border-l2)',
          borderRadius: '999px',
          background: checked ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-bg-layer-2)',
          position: 'relative',
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.45 : 1,
          transition: 'background .15s ease, opacity .15s ease',
        },
      }, h('span', {
        style: {
          position: 'absolute',
          top: '2px',
          left: checked ? '18px' : '2px',
          width: '14px',
          height: '14px',
          borderRadius: '50%',
          background: '#fff',
          boxShadow: '0 1px 2px rgba(0,0,0,.28)',
          transition: 'left .15s ease',
        },
      }));
    }

    // ---- open dialog state shared between context menus and the overlay slot ----
    let dialogSpec = null;
    const dialogSubs = new Set();
    function openDialog(spec) {
      dialogSpec = spec;
      for (const notify of dialogSubs) notify();
    }
    function closeDialog() {
      dialogSpec = null;
      for (const notify of dialogSubs) notify();
    }
    function useDialogSpec() {
      const [, force] = useState(0);
      useEffect(() => {
        const notify = () => force((n) => n + 1);
        dialogSubs.add(notify);
        return () => { dialogSubs.delete(notify); };
      }, []);
      return dialogSpec;
    }

    function ScopeDialog({ spec, onClose }) {
      const [state, setState] = useState(null);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState('');
      const [query, setQuery] = useState('');
      const [diag, setDiag] = useState('');
      const level = spec.level;
      const isSession = level === 'session';

      const load = useCallback(async (fresh) => {
        try {
          const data = await call(isSession
            ? { op: fresh ? 'refresh' : 'state', sessionId: spec.id }
            : { op: fresh ? 'refresh' : 'state', workspaceId: spec.id });
          setState(data);
          setError('');
        } catch (err) {
          setError(String(err?.message ?? err));
        }
      }, [isSession, spec.id]);

      useEffect(() => { load(true); }, [load]);

      useEffect(() => {
        const onKey = (event) => { if (event.key === 'Escape') onClose(); };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [onClose]);

      const pick = async (row, value) => {
        setBusy(row.key);
        setError('');
        try {
          const result = await call({
            op: 'set',
            level,
            id: spec.id,
            key: row.key,
            value,
          });
          if (result?.application === 'restart-required') setError('已保存；需要重启 DSH 才能完全生效');
          await load(false);
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy('');
        }
      };

      const toggle = (row) => {
        const value = localValue(row, level);
        const current = isExplicit(value) ? value : row.effective;
        const next = current === 'on' ? 'off' : 'on';
        const parent = parentValue(row, level);
        pick(row, next === parent ? 'inherit' : next).catch(() => {});
      };

      const rows = (state?.rows ?? []).filter((row) => row.scoped && (
        !query || row.name.toLowerCase().includes(query.toLowerCase())
      ));
      const onRows = rows.filter((row) => row.parent !== 'off');
      const offRows = rows.filter((row) => row.parent === 'off');

      const renderRow = (row) => {
        const value = localValue(row, level);
        const explicit = isExplicit(value);
        const checked = explicit ? value === 'on' : row.effective === 'on';
        const parent = parentValue(row, level);
        return h('div', {
          key: row.key,
          style: {
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1fr) auto',
            gap: '16px',
            alignItems: 'center',
            padding: '11px 4px',
            borderTop: theme.border,
          },
        },
          h('div', { style: { minWidth: 0 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 } },
              h('div', { title: row.name, style: { fontWeight: 500, color: theme.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.name),
              h(ScopeBadge, { row }),
            ),
            h('div', { style: { marginTop: '3px', fontSize: '11px', color: theme.faint, lineHeight: 1.5 } },
              `${capabilityText(row)} · ${reasonText(row)}`),
          ),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '14px' } },
            h('div', { style: { textAlign: 'right', minWidth: '148px' } },
              h('div', { style: { fontSize: '12px', color: theme.muted } },
                explicit ? '本层已固定' : `跟随${parentName(row, level)}`),
              h('div', { style: { marginTop: '3px', fontSize: '11px', color: theme.faint, display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '5px' } },
                explicit
                  ? h('button', {
                    type: 'button',
                    disabled: busy === row.key,
                    onClick: () => { pick(row, 'inherit').catch(() => {}); },
                    style: {
                      border: 0, background: 'transparent', padding: 0, cursor: 'pointer',
                      color: 'var(--dsw-alias-brand-primary)', fontSize: '11px', marginLeft: '6px',
                    },
                  }, '恢复继承')
                  : null),
            ),
            row.scoped
              ? h(Switch, {
                checked,
                disabled: busy === row.key,
                label: `${row.name} 在本层${checked ? '关闭' : '开启'}`,
                hint: row.capability ? '' : '该插件通过 llm/stream 拦截请求；关闭后本会话跳过它',
                onChange: () => toggle(row),
              })
              : h('span', { style: { fontSize: '11px', color: theme.faint, minWidth: '36px', textAlign: 'center' } }, '仅全局'),
          ),
        );
      };

      const group = (title, list) => list.length === 0 ? null : h('div', { style: { marginTop: '10px' } },
        h('div', { style: { fontSize: '11px', color: theme.faint, padding: '0 4px 2px' } }, title),
        list.map(renderRow),
      );

      return h('div', {
        style: {
          position: 'fixed', inset: 0, zIndex: 1000,
          background: 'rgba(0,0,0,.38)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        },
        onMouseDown: (event) => { if (event.target === event.currentTarget) onClose(); },
      },
        h('div', {
          role: 'dialog',
          'aria-modal': 'true',
          style: {
            width: 'min(780px, 94vw)', maxHeight: '86vh',
            display: 'flex', flexDirection: 'column',
            borderRadius: '14px', padding: '18px 20px',
            background: theme.overlay,
            color: theme.text,
            boxShadow: '0 24px 70px rgba(0,0,0,.35)',
            border: theme.strongBorder,
            fontSize: '13px',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px' } },
            h('div', null,
              h('div', { style: { fontSize: '15px', fontWeight: 600, color: theme.text } },
                isSession ? '插件作用域 · 这个会话' : '插件作用域 · 这个工作区'),
              spec.title
                ? h('div', { style: { marginTop: '3px', fontSize: '12px', color: theme.muted } }, `「${spec.title}」`)
                : null,
              h('div', { style: { marginTop: '3px', fontSize: '12px', color: theme.faint } },
                isSession
                  ? (state?.workspaceTitle
                    ? `默认跟随工作区「${state.workspaceTitle}」；父会话有覆盖时跟随父会话；改动只影响这个会话。`
                    : '默认跟随工作区；父会话有覆盖时跟随父会话；改动只影响这个会话。')
                  : '默认跟随全局；改动只影响这个工作区。'),
            ),
            h('button', {
              type: 'button',
              onClick: onClose,
              style: {
                border: theme.border, background: 'transparent', color: theme.text,
                borderRadius: '7px', padding: '5px 11px', cursor: 'pointer', fontSize: '12px',
              },
            }, '关闭'),
          ),
          error ? h('div', { style: { marginTop: '8px', fontSize: '12px', color: theme.warn } }, error) : null,
          diag ? h('div', { style: { marginTop: '6px', fontSize: '12px', color: theme.muted, whiteSpace: 'pre-wrap' } }, diag) : null,
          !state
            ? h('div', { style: { padding: '30px 0', color: theme.muted } }, '正在读取…')
            : rows.length === 0
              ? h('div', { style: { padding: '26px 0', color: theme.muted, lineHeight: 1.7 } },
                query
                  ? '没有匹配的会话级插件。'
                  : '这个层级没有会话级插件；仅全局插件在“插件管理 → 作用域”里管理。')
              : h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 } },
                h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', marginTop: '12px' } },
                  h('input', {
                    value: query,
                    placeholder: '按名字筛选…',
                    onChange: (event) => setQuery(event.target.value),
                    style: {
                      flex: 1, minWidth: '160px', fontSize: '12px', padding: '6px 9px',
                      borderRadius: '7px', border: theme.border, background: theme.surface, color: theme.text,
                    },
                  }),
                  h('button', {
                    type: 'button',
                    onClick: () => { load(true).catch(() => {}); },
                    style: { border: theme.border, background: 'transparent', color: theme.text, borderRadius: '7px', padding: '5px 11px', cursor: 'pointer', fontSize: '12px' },
                  }, '刷新'),
                  isSession ? h('button', {
                    type: 'button',
                    onClick: async () => {
                      setDiag('正在自检…');
                      try {
                        const data = await call({ op: 'debug', sessionId: spec.id });
                        const agent = data.agents?.[0];
                        setDiag(`本会话隐藏工具 ${data.hidden?.length ?? 0} 个；实际可见 ${agent?.visibleCount ?? '?'} 个${agent?.fallback ? '（静态估算）' : ''}；ops_read_docx 可见=${agent?.opsVisible ?? '?'}；agent=${agent?.agentId ?? '未找到'}`);
                      } catch (err) {
                        setDiag(String(err?.message ?? err));
                      }
                    },
                    style: { border: theme.border, background: 'transparent', color: theme.text, borderRadius: '7px', padding: '5px 11px', cursor: 'pointer', fontSize: '12px' },
                  }, '自检') : null,
                ),
                h('div', { style: { marginTop: '8px', fontSize: '11px', color: theme.faint, lineHeight: 1.6 } },
                  '只列会话级插件：工具或提示词会随会话变化。开关只改这一层——拨动后固定本层，点“恢复继承”回到跟随。改动在下一次模型请求时生效。'),
                h('div', { style: { maxHeight: '58vh', overflowY: 'auto', paddingRight: '4px', marginTop: '4px' } },
                  group('上一层已开启', onRows),
                  group('上一层已关闭', offRows),
                ),
              ),
        ),
      );
    }

    function OverlayHost() {
      const spec = useDialogSpec();
      if (!spec) return null;
      return h(ScopeDialog, { key: `${spec.level}:${spec.id}`, spec, onClose: closeDialog });
    }

    function ScopesTab() {
      const [state, setState] = useState(null);
      const [workspaceId, setWorkspaceId] = useState('');
      const [message, setMessage] = useState('');
      const [busy, setBusy] = useState('');
      const [query, setQuery] = useState('');

      const load = useCallback((ws, fresh) => {
        call({ op: fresh ? 'refresh' : 'state', workspaceId: ws || undefined })
          .then((data) => { setState(data); setMessage(''); })
          .catch((error) => setMessage(String(error?.message ?? error)));
      }, []);

      useEffect(() => { load(workspaceId, !state); }, [load, workspaceId]);

      const pick = useCallback(async (row, level, value) => {
        const payload = { op: 'set', level, key: row.key, value };
        if (level === 'workspace') {
          if (!workspaceId) { setMessage('先在上方选择一个工作区'); return; }
          payload.id = workspaceId;
        }
        setBusy(`${row.key}:${level}`);
        setMessage('');
        try {
          const result = await call(payload);
          if (result?.application === 'restart-required') setMessage('已保存；该改动需要重启 DSH 后完全生效');
          else if (result?.application === 'overridden') setMessage('已保存；当前被别的配置覆盖，重启后再看');
          await load(workspaceId, false);
        } catch (error) {
          setMessage(String(error?.message ?? error));
        } finally {
          setBusy('');
        }
      }, [workspaceId, load]);

      const manage = useCallback(async (row, on) => {
        setBusy(`${row.key}:manage`);
        setMessage('');
        try {
          const result = await call({ op: 'manage', key: row.key, value: on ? 'on' : 'off' });
          if (result?.restartRequired) setMessage('已写入；这项改动需要重启 DSH 后才会真正接管');
          else if (result?.application === 'applied') setMessage(on ? '已接管：新会话按作用域挂载，旧会话不受影响' : '已取消接管');
          await load(workspaceId, false);
        } catch (error) {
          setMessage(String(error?.message ?? error));
        } finally {
          setBusy('');
        }
      }, [workspaceId, load]);

      if (!state) {
        return h('div', { style: { padding: '18px', fontSize: '13px', color: theme.muted } },
          message || '正在读取插件作用域…');
      }

      const rows = state.rows ?? [];
      const needle = query.trim().toLowerCase();
      const match = (row) => !needle || row.name.toLowerCase().includes(needle);
      const filtered = rows.filter((row) => !row.protected && match(row));
      const sessionRows = filtered.filter((row) => row.scoped);
      const globalRows = filtered.filter((row) => !row.scoped);
      const selectedWorkspace = (state.workspaces ?? []).find((workspace) => workspace.id === workspaceId);
      const level = workspaceId ? 'workspace' : 'global';
      const GRID = 'minmax(0, 1.8fr) minmax(120px, 1fr) 52px';

      const heading = h('div', {
        style: {
          display: 'grid', gridTemplateColumns: GRID, gap: '10px',
          padding: '0 4px 7px', fontSize: '11px', color: theme.faint,
        },
      }, ['插件', '本层状态', '开关'].map((cell, index) => h('div', {
        key: cell,
        style: index === 0 ? undefined : { textAlign: 'right' },
      }, cell)));

      const section = (title, count, list) => h('div', { key: title, style: { marginTop: '10px' } },
        h('div', {
          style: {
            display: 'flex', alignItems: 'center', gap: '8px',
            padding: '7px 4px 5px', fontSize: '11px', color: theme.muted,
            borderBottom: theme.border,
          },
        },
          h('span', { style: { fontWeight: 600 } }, title),
          h('span', { style: { color: theme.faint } }, `${count} 个`),
        ),
        list.length === 0
          ? h('div', { style: { padding: '12px 4px', fontSize: '12px', color: theme.faint } }, '没有匹配项。')
          : list.map(renderRow),
      );

      const renderRow = (row) => {
        const busyHere = busy.startsWith(`${row.key}:`);
        const value = level === 'workspace' ? row.workspace : row.global;
        const explicit = isExplicit(value);
        const checked = explicit ? value === 'on' : row.effective === 'on';
        const parent = row.global;
        const canToggle = level === 'global' ? true : (row.scoped && !!workspaceId);

        return h('div', {
          key: row.key,
          style: { display: 'grid', gridTemplateColumns: GRID, gap: '10px', padding: '10px 4px', borderTop: theme.border, alignItems: 'center' },
        },
          h('div', { style: { minWidth: 0 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 } },
              h('div', { title: row.name, style: { fontWeight: 500, color: theme.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } },
                row.name),
              h(ScopeBadge, { row }),
              row.protected ? h('span', { style: { fontSize: '10px', color: theme.faint, flex: '0 0 auto' } }, '基础 · 不参与') : null),
            h('div', { style: { marginTop: '3px', fontSize: '11px', color: theme.faint, lineHeight: 1.5 } },
              `${capabilityText(row)} · ${reasonText(row)}`),
          ),
          h('div', { style: { fontSize: '12px', color: theme.muted, textAlign: 'right' } },
            level === 'global'
              ? '全局默认'
              : (explicit
                ? h('span', null,
                  '本层已固定',
                  h('button', {
                    type: 'button',
                    disabled: busyHere,
                    onClick: () => { pick(row, 'workspace', 'inherit').catch(() => {}); },
                    style: { marginLeft: '8px', border: 0, background: 'transparent', color: theme.brand, cursor: 'pointer', fontSize: '11px', padding: 0 },
                  }, '恢复继承'))
                : '跟随全局')),
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end' } },
            canToggle
              ? h(Switch, {
                checked,
                disabled: busyHere || (row.protected && checked),
                label: `${row.name} ${checked ? '关闭' : '开启'}`,
                hint: row.capability ? '' : '该插件通过 llm/stream 拦截请求；关闭后本会话跳过它',
                onChange: () => {
                  const current = explicit ? value : row.effective;
                  pick(row, level, current === 'on' ? 'off' : 'on').catch(() => {});
                },
              })
              : h('span', { style: { fontSize: '12px', color: theme.faint } }, '—')),
        );
      };

      return h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: '14px', fontSize: '13px', padding: '4px 2px', color: theme.text },
      },
        h('div', null,
          h('div', { style: { fontSize: '15px', fontWeight: 600, color: theme.text } }, '第三方插件作用域'),
          h('div', { style: { marginTop: '4px', color: theme.muted, lineHeight: 1.65 } },
            '类型按插件描述自动判定：工具、模型、提示词等会随会话变化的是“会话级”；壁纸、界面、管理、远程连接类只在全局生效的是“仅全局”。远程/隧道插件固定全局，避免关掉会话时把连接通道一起关掉。开关只改“这一层”，右侧文字说明它当前是跟随上一层还是本层已固定。'),
          message
            ? h('div', { style: { marginTop: '6px', fontSize: '12px', color: theme.warn } }, message)
            : null,
        ),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
          h('span', { style: { fontSize: '12px', color: theme.muted } }, '编辑层级：'),
          h('select', {
            value: workspaceId,
            onChange: (event) => setWorkspaceId(event.target.value),
            style: {
              fontSize: '12px', padding: '5px 9px', borderRadius: '7px',
              border: theme.border, background: theme.surface, color: theme.text, minWidth: '210px',
            },
          },
            h('option', { value: '' }, '全局'),
            (state.workspaces ?? []).map((workspace) =>
              h('option', { key: workspace.id, value: workspace.id }, `工作区 · ${workspace.title}`)),
          ),
          h('input', {
            value: query,
            placeholder: '按名字筛选…',
            onChange: (event) => setQuery(event.target.value),
            style: {
              flex: 1, minWidth: '150px', fontSize: '12px', padding: '6px 9px',
              borderRadius: '7px', border: theme.border, background: theme.surface, color: theme.text,
            },
          }),
          h('button', {
            type: 'button',
            onClick: () => { load(workspaceId, true).catch(() => {}); },
            style: { border: theme.border, background: 'transparent', color: theme.text, borderRadius: '7px', padding: '5px 11px', cursor: 'pointer', fontSize: '12px' },
          }, '刷新'),
        ),
        h('div', { style: { fontSize: '11px', color: theme.faint } },
          workspaceId
            ? `正在编辑工作区「${selectedWorkspace?.title ?? workspaceId}」；会话级开关在会话 “…” 菜单里。`
            : '正在编辑全局默认；选择工作区可改该工作区的覆盖。会话级开关在会话 “…” 菜单里。'),
        h('div', { style: { borderTop: theme.border, paddingTop: '8px', maxHeight: '62vh', overflowY: 'auto', paddingRight: '4px' } },
          heading,
          section('会话级插件', sessionRows.length, sessionRows),
          section('仅全局插件', globalRows.length, globalRows),
        ),
        h('div', { style: { fontSize: '11px', color: theme.faint } },
          `存储：${state.storage ?? ''}`),
      );
    }

    // Sits in the New Session row beside the workspace and preset controls, so a
    // session can be scoped before its first message is sent.
    function NewSessionScope({ sessionId }) {
      if (!sessionId) return null;
      return h('button', {
        type: 'button',
        title: '设置这个新会话的第三方插件作用域',
        onClick: () => openDialog({ level: 'session', id: sessionId, title: '新会话' }),
        style: {
          border: theme.border,
          background: 'transparent',
          color: theme.muted,
          borderRadius: '999px',
          padding: '3px 10px',
          cursor: 'pointer',
          fontSize: '12px',
          lineHeight: '18px',
          whiteSpace: 'nowrap',
        },
      }, '插件作用域');
    }

    function IconScope() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.2, strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
        h('rect', { x: 2.25, y: 2.25, width: 11.5, height: 3.1, rx: 1.1 }),
        h('rect', { x: 2.25, y: 6.45, width: 8.5, height: 3.1, rx: 1.1 }),
        h('rect', { x: 2.25, y: 10.65, width: 5.4, height: 3.1, rx: 1.1 }),
      )
    }

    function workspaceMenu(ctx) {
      return ctx.effect(() => ctx.contextMenus.register({
        id: 'dsh-plugins-scope:workspace',
        target: 'workspace',
        order: 150,
        resolve: async (target) => {
          const workspaceId = target.workspaceId ?? target.id;
          return [{
            id: 'plugin-scopes:open',
            label: '插件作用域…',
            icon: { key: 'plugin-scope' },
            run: () => openDialog({
              level: 'workspace',
              id: workspaceId,
              title: target.displayTitle ?? '',
            }),
          }];
        },
      }), 'plugin-scopes: workspace menu');
    }

    function sessionMenu(ctx) {
      return ctx.effect(() => ctx.contextMenus.register({
        id: 'dsh-plugins-scope:session',
        target: 'session',
        order: 250,
        resolve: async (target) => {
          const sessionId = target.sessionId ?? target.id;
          return [{
            id: 'plugin-scopes:open',
            label: '插件作用域…',
            icon: { key: 'plugin-scope' },
            run: () => openDialog({
              level: 'session',
              id: sessionId,
              title: target.displayTitle ?? '',
            }),
          }];
        },
      }), 'plugin-scopes: session menu');
    }

    return {
      inject: ['slots', 'contextMenus'],
      apply(ctx) {
        installSlotScopeGuard(ctx);
        installContextMenuGuard(ctx);
        ctx.slots.inject('plugins.tab', () => ctx.slots.register({
          name: 'plugins.tab',
          id: 'plugin-scopes',
          order: 20,
          label: '作用域',
        }, ScopesTab));
        ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
          name: 'conversation.hero.options',
          id: 'plugin-scopes-new',
          order: 30,
          label: '插件作用域',
        }, NewSessionScope));
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'plugin-scopes-client-ui',
          order: 900,
          inject: (sessionId) => ({ sessionId }),
        }, ClientUiHider));
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'plugin-scopes-dialog',
          order: 800,
          label: '插件作用域窗口',
        }, OverlayHost));
        ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
          name: 'contextMenu.icon',
          key: 'plugin-scope',
        }, IconScope));
        workspaceMenu(ctx);
        sessionMenu(ctx);
      },
    };
  },
});
