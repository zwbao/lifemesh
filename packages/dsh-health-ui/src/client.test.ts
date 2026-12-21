/**
 * The browser half (`src/client.js`) evaluated the way dsh-client-modules evaluates a bundle: the
 * `window.__ModuleLoader__.load` factory with a `require` that answers only the module table. The plugin
 * is then applied to a recording client context, and the panel/glyph components are rendered through a
 * stand-in React to check what they would put on screen.
 */
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const source = await readFile(new URL('./client.js', import.meta.url), 'utf8');
const ORIGIN = 'http://127.0.0.1:8787';

/** A stand-in React: records the element tree instead of rendering it. */
const react = {
  createElement: (tag: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ tag, props: props ?? {}, children }),
};

function load({ baseURI = `${ORIGIN}/` }: { baseURI?: string } = {}) {
  const listeners = new Map<string, (event: unknown) => void>();
  const window = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
  };
  const document = { baseURI };
  const context = vm.createContext({ window, document, console, URL });
  vm.runInContext('window.__ModuleLoader__ = { load: (registration) => { globalThis.registration = registration; } };', context);
  vm.runInContext(source, context);
  const registration = (context as { registration?: { id: string; factory: (require: (name: string) => unknown) => unknown } }).registration;
  if (!registration) throw new Error('the bundle never called window.__ModuleLoader__.load');
  const required: string[] = [];
  const plugin = registration.factory(((name: string) => {
    required.push(name);
    if (name === 'react') return react;
    throw new Error(`unexpected module request ${name}`);
  }) as never) as { name: string; panelId: string; inject: string[]; apply: (ctx: unknown) => void };
  return { registration, plugin, required, window, listeners };
}

/** A client context that records what the plugin registers and returns disposers it can fire. */
function recordingContext(layout?: { selectPanel: (id: unknown) => void }) {
  const effects: Array<{ disposer: () => void; label: string }> = [];
  const locale = { registered: [] as Array<[string, unknown]>, bound: null as string | null };
  const slots: Array<{ slot: string; options: Record<string, unknown>; component: unknown }> = [];
  const ctx = {
    locale: {
      bind: (ns: string) => {
        locale.bound = ns;
        return (key: string) => key;
      },
      register: (ns: string, dict: unknown) => {
        locale.registered.push([ns, dict]);
        return () => undefined;
      },
    },
    slots: {
      inject: (slot: string, register: () => unknown, _async?: unknown) => {
        const entry = register() as { options: Record<string, unknown>; component: unknown };
        slots.push({ slot, options: entry.options, component: entry.component });
        return () => undefined;
      },
      register: (options: Record<string, unknown>, component: unknown) => ({ options, component }),
    },
    layout,
    effect: (setup: () => () => void, label?: string) => {
      const disposer = setup();
      effects.push({ disposer, label: label ?? '' });
      return disposer;
    },
  };
  return { ctx, effects, locale, slots };
}

function findElement(tree: unknown, predicate: (node: { tag: unknown; props: Record<string, unknown> }) => boolean): { tag: unknown; props: Record<string, unknown>; children: unknown[] } | undefined {
  if (!tree || typeof tree !== 'object') return undefined;
  const node = tree as { tag: unknown; props: Record<string, unknown>; children: unknown[] };
  if (predicate(node)) return node;
  for (const child of node.children ?? []) {
    const found = findElement(child, predicate);
    if (found) return found;
  }
  return undefined;
}

describe('the dsh browser half of the UI plugin', () => {
  it('is a module-table bundle that only asks for the React baseline', () => {
    const requests = [...source.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]!);
    expect(requests).toEqual(['react']);
    const { registration } = load();
    expect(registration.id).toBe('@lifemesh/dsh-health-ui');
    // No browser global a dynamic half is not allowed to touch: the bundle reaches fetch through the framed app.
    expect(source).not.toMatch(/\bfetch\(/);
    expect(source).not.toMatch(/\bsetTimeout\(/);
  });

  it('registers the dictionary, the main panel keyed `lifemesh` and the sidebar row with the same id', () => {
    const { plugin, required } = load();
    expect(required).toEqual(['react']);
    expect(plugin.name).toBe('@lifemesh/dsh-health-ui');
    expect(plugin.panelId).toBe('lifemesh');
    // Services, not package ids: the browser Cordis only knows `locale`, `slots` (from the renderer) and `layout`.
    expect(plugin.inject).toEqual(['locale', 'slots', 'layout']);
    expect(plugin.inject).not.toContain('@deepseek-ai/dsh-client-ui-slots');
    const { ctx, effects, locale, slots } = recordingContext();
    plugin.apply(ctx);
    expect(locale.bound).toBe('@lifemesh/dsh-health-ui');
    expect(locale.registered).toHaveLength(1);
    expect(locale.registered[0]![1]).toMatchObject({ zh: { 'panel.label': 'LifeMesh' }, en: { 'panel.label': 'LifeMesh' } });
    const main = slots.find((s) => s.slot === 'main');
    const row = slots.find((s) => s.slot === 'sidebar.panellist');
    expect(main?.options).toMatchObject({ name: 'main', key: 'lifemesh' });
    expect(row?.options).toMatchObject({ name: 'sidebar.panellist', id: 'lifemesh', order: 60 });
    // The row label is resolved late through the bound translator, so a locale switch relabels it.
    expect(typeof row!.options.label).toBe('function');
    expect((row!.options.label as () => string)()).toBe('panel.label');
    expect(effects.map((e) => e.label)).toEqual(['lifemesh-health-ui: dictionaries', 'lifemesh-health-ui: main panel', 'lifemesh-health-ui: sidebar row', 'lifemesh-health-ui: frame messages']);
    for (const effect of effects) expect(() => effect.disposer()).not.toThrow();
  });

  it('frames the same-origin app, resolved against the document base', () => {
    const { plugin } = load();
    const { ctx, slots } = recordingContext();
    plugin.apply(ctx);
    const Panel = slots.find((s) => s.slot === 'main')!.component as (props: Record<string, unknown>) => unknown;
    const frame = findElement(Panel({}), (node) => node.tag === 'iframe');
    expect(frame?.props.src).toBe(`${ORIGIN}/lifemesh/?embed=1`);
    expect(frame?.props.style).toMatchObject({ border: '0', width: '100%', height: '100%' });
    expect(frame?.props.allow).toBe('clipboard-write');
    // Behind a path prefix the app still resolves next to the document.
    const prefixed = load({ baseURI: `${ORIGIN}/dsh/` });
    const second = recordingContext();
    prefixed.plugin.apply(second.ctx);
    const PrefixedPanel = second.slots.find((s) => s.slot === 'main')!.component as (props: Record<string, unknown>) => unknown;
    expect(findElement(PrefixedPanel({}), (node) => node.tag === 'iframe')?.props.src).toBe(`${ORIGIN}/dsh/lifemesh/?embed=1`);
  });

  it('seeds the legacy session editor only when empty, with no attachment or pending command', async () => {
    const { plugin, listeners } = load();
    const { ctx, slots } = recordingContext();
    const state = { draft: '', attachmentIds: [] as string[], occurrences: [] as string[], phase: 'plain' };
    const writes: string[] = [];
    const input = {
      state: { getSnapshot: () => state },
      setDraft: (text: string) => { writes.push(text); state.draft = text; },
    };
    const conversation = { input: { for: () => input } };
    const services: Record<string, unknown> = {
      workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'ws', title: 'Test' }] }) } },
      uiWorkspace: { openWorkspace: (_target: string, beforeOpen: (id: string) => void) => beforeOpen('session') },
      sessions: { scope: () => ({ get: () => conversation }) },
      conversation,
    };
    plugin.apply({ ...ctx, get: (name: string) => services[name] });
    const Panel = slots.find(s => s.slot === 'main')!.component as () => unknown;
    const source = {};
    const ref = findElement(Panel(), n => n.tag === 'iframe')!.props.ref as (node: unknown) => void;
    ref({ contentWindow: source });
    const results: string[] = [];
    const port = { postMessage: (result: string) => results.push(result), close: () => {} };
    const request = () => listeners.get('message')!({
      origin: ORIGIN, source, ports: [port], data: { type: 'lifemesh:draft', text: 'test', target: 'ws' },
    });
    state.phase = 'claimed';
    await request();
    state.phase = 'plain';
    state.attachmentIds = ['file'];
    await request();
    state.attachmentIds = [];
    await request();
    await request();
    ref(null);
    await request();
    expect(writes).toEqual(['test']);
    expect(results).toEqual(['busy', 'busy', 'ready', 'busy']);
  });

  it('matches the Mitosis artwork in the sidebar and both DSH package manifests', async () => {
    const { plugin } = load();
    const { ctx, slots } = recordingContext();
    plugin.apply(ctx);
    const Glyph = slots.find((s) => s.slot === 'sidebar.panellist')!.component as (props: { size?: number; active?: boolean }) => unknown;
    const svg = await readFile(new URL('./web/lifemesh.svg', import.meta.url), 'utf8');
    for (const pkg of ['../package.json', '../../dsh-health-suite/package.json']) {
      const file = new URL(pkg, import.meta.url);
      const { icon } = JSON.parse(await readFile(file, 'utf8'));
      expect(await readFile(new URL(icon, file), 'utf8')).toBe(svg);
    }
    expect(svg).toContain('fill-rule="evenodd"');
    for (const active of [true, false]) {
      const glyph = findElement(Glyph({ size: 18, active }), node => node.tag === 'svg')!;
      expect(glyph.props).toMatchObject({ viewBox: '0 0 100 100', width: 18, height: 18, fill: 'currentColor', stroke: 'none' });
      expect(glyph.children).toHaveLength(1);
      const mark = findElement(glyph, node => node.tag === 'path')!;
      expect(mark.props).toMatchObject({ fillRule: 'evenodd', transform: 'rotate(-45 50 50)' });
      expect(svg).toContain(`d="${mark.props.d}"`);
      expect(svg).toContain(`transform="${mark.props.transform}"`);
    }
  });

  it('follows the frame back to the conversation only for same-origin asks', () => {
    const { plugin, window, listeners } = load();
    const selected: unknown[] = [];
    const { ctx, slots } = recordingContext({ selectPanel: (id: unknown) => selected.push(id) });
    plugin.apply(ctx);
    const onMessage = listeners.get('message');
    expect(onMessage).toBeTypeOf('function');
    onMessage!({ origin: 'https://evil.example', data: { type: 'lifemesh:navigate', panel: 'conversation' } });
    onMessage!({ origin: ORIGIN, data: { type: 'other' } });
    onMessage!({ origin: ORIGIN, data: 'lifemesh:navigate' });
    expect(selected).toEqual([]);
    const Panel = slots.find((slot) => slot.slot === 'main')!.component as () => unknown;
    const frame = findElement(Panel(), node => node.tag === 'iframe')!;
    const source = {};
    (frame.props.ref as (node: unknown) => void)({ contentWindow: source });
    const data = { type: 'lifemesh:navigate', panel: 'conversation' };
    onMessage!({ origin: ORIGIN, source: {}, data });
    expect(selected).toEqual([]);
    onMessage!({ origin: ORIGIN, source, data });
    expect(selected).toEqual([null]);
    // Without a layout service the message is simply ignored.
    const bare = load();
    const third = recordingContext();
    bare.plugin.apply(third.ctx);
    expect(() => bare.listeners.get('message')!({ origin: ORIGIN, data: { type: 'lifemesh:navigate', panel: 'conversation' } })).not.toThrow();
    expect(listeners.size).toBe(1);
  });
});
