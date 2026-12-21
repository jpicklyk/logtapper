// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSignal } from 'solid-js';
import type {
  AnalysisArtifact,
  AppStateFile,
  Bookmark,
  LoadWorkspaceV4Result,
  WorkspaceAgentLoadEvent,
  WorkspaceEntry,
} from '@bridge/types';
import {
  SOLID_MIRROR_KEY,
  createWorkspaceStore,
  mirrorToStoredTabs,
} from './workspaceStore';
import type {
  ShellLayoutPort,
  WorkspaceSessionActions,
  WorkspaceSessions,
  WorkspaceStore,
} from './workspaceStore';
import { writeSolidLayout } from './layoutBlob';
import type { SolidLayout } from './layoutBlob';
import { collapsedStorageKey, widthsStorageKey } from '../shell';

// The store is the only module here that talks to the bridge, so both bridge
// modules are mocked wholesale (the presenceStore.test.ts pattern).
const getAppStateMock = vi.fn<() => Promise<AppStateFile>>();
const saveAppStateMock = vi.fn<(s: AppStateFile) => Promise<void>>();
const loadWorkspaceV4Mock = vi.fn<(p: string) => Promise<LoadWorkspaceV4Result>>();
const saveWorkspaceV4Mock = vi.fn<(o: Record<string, unknown>) => Promise<void>>();
const autoSaveWorkspaceMock = vi.fn<(o: Record<string, unknown>) => Promise<string>>();
const beginSwitchMock = vi.fn<() => Promise<void>>();
const syncWorkspaceEnvelopeMock = vi.fn<(o: Record<string, unknown>) => Promise<void>>();
const renameMock = vi.fn<(r: unknown) => Promise<WorkspaceEntry>>();
const deleteMock = vi.fn<(r: unknown) => Promise<void>>();
const restoreSessionMock = vi.fn<(o: unknown) => Promise<void>>();
const setUnopenedMock = vi.fn<(s: unknown[]) => Promise<void>>();
const setWorkspaceAnalysesMock = vi.fn<(a: AnalysisArtifact[]) => Promise<void>>();
const startupFileMock = vi.fn<() => Promise<string | null>>();

vi.mock('@bridge/commands', () => ({
  getAppState: () => getAppStateMock(),
  saveAppState: (s: AppStateFile) => saveAppStateMock(s),
  loadWorkspaceV4: (p: string) => loadWorkspaceV4Mock(p),
  saveWorkspaceV4: (o: Record<string, unknown>) => saveWorkspaceV4Mock(o),
  autoSaveWorkspace: (o: Record<string, unknown>) => autoSaveWorkspaceMock(o),
  beginWorkspaceSwitch: () => beginSwitchMock(),
  syncWorkspaceEnvelope: (o: Record<string, unknown>) => syncWorkspaceEnvelopeMock(o),
  renameWorkspace: (r: unknown) => renameMock(r),
  deleteWorkspace: (r: unknown) => deleteMock(r),
  restoreWorkspaceSession: (o: unknown) => restoreSessionMock(o),
  setUnopenedWorkspaceSessions: (s: unknown[]) => setUnopenedMock(s),
  setWorkspaceAnalyses: (a: AnalysisArtifact[]) => setWorkspaceAnalysesMock(a),
  getStartupFile: () => startupFileMock(),
}));

type ListChanged = (p: { workspaceId: string; action: string }) => void;
type AgentLoad = (p: WorkspaceAgentLoadEvent) => void;
const listeners: {
  list: ListChanged[];
  auto: ((p: unknown) => void)[];
  restored: ((p: unknown) => void)[];
  agentLoad: AgentLoad[];
} = {
  list: [], auto: [], restored: [], agentLoad: [],
};
const unlistened: string[] = [];

vi.mock('@bridge/events', () => ({
  onWorkspaceListChanged: (cb: ListChanged) => {
    listeners.list.push(cb);
    return Promise.resolve(() => unlistened.push('list'));
  },
  onWorkspaceAutoSaved: (cb: (p: unknown) => void) => {
    listeners.auto.push(cb);
    return Promise.resolve(() => unlistened.push('auto'));
  },
  onWorkspaceAgentLoad: (cb: AgentLoad) => {
    listeners.agentLoad.push(cb);
    return Promise.resolve(() => unlistened.push('agentLoad'));
  },
  onWorkspaceRestored: (cb: (p: unknown) => void) => {
    listeners.restored.push(cb);
    return Promise.resolve(() => unlistened.push('restored'));
  },
}));

// `consumeStartupFile` memoises its backend read per module instance, so the
// module registry is reset between tests (below) to keep each test independent.
// Partial mock: the rest of the `@workspace` barrel (the restore planners,
// `buildAppStatePayload`, `reconcileWorkspaceList`, `normalizePath`) is the
// real thing — only the backend-reading `consumeStartupFile` is replaced.
vi.mock('@workspace', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@workspace')>()),
  consumeStartupFile: () => startupFileMock(),
}));

// ── fakes ────────────────────────────────────────────────────────────────────

interface Fakes {
  sessions: WorkspaceSessions;
  actions: WorkspaceSessionActions;
  opened: string[];
  closed: string[];
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  store: Record<string, string>;
}

function makeFakes(): Fakes {
  // Reactive like the real session store's `order`, so the store's membership
  // effect (open/close → dirty) is exercised, not just the restore plumbing.
  const [order, setOrder] = createSignal<readonly string[]>([]);
  const paths = new Map<string, string>();
  const opened: string[] = [];
  const closed: string[] = [];
  const store: Record<string, string> = {};
  return {
    opened,
    closed,
    store,
    storage: {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v; },
      removeItem: (k: string) => { delete store[k]; },
    },
    sessions: {
      order,
      focusedId: () => order()[0] ?? null,
      byId: (id) => (paths.has(id) ? { load: { filePath: paths.get(id)! } } : undefined),
    },
    actions: {
      openPath: (path) => {
        opened.push(path);
        const id = `sess-${opened.length}`;
        paths.set(id, path); // before the order, as the real store batches both
        setOrder((prev) => [...prev, id]);
        return Promise.resolve(id);
      },
      close: (id) => {
        closed.push(id);
        setOrder((prev) => prev.filter((x) => x !== id));
        return Promise.resolve();
      },
    },
  };
}

function ltw(overrides: Partial<LoadWorkspaceV4Result> = {}): LoadWorkspaceV4Result {
  return {
    workspaceName: 'wifi-debug',
    workspaceId: 'ws-1',
    savedAt: 1000,
    sessions: [],
    pipelineChain: { chain: [], disabledIds: [] },
    editorTabs: [],
    layout: null,
    analyses: [],
    sessionData: [],
    ...overrides,
  } as LoadWorkspaceV4Result;
}

function manifestSession(filePath: string) {
  return { filePath, sourceName: filePath, sourceType: 'Logcat' };
}

function emptySessionData() {
  return { bookmarks: [], analyses: [], activeProcessorIds: [], disabledProcessorIds: [] };
}

const appState = (workspaces: AppStateFile['workspaces'], activeWorkspaceId: string | null): AppStateFile =>
  ({ workspaces, activeWorkspaceId });

const entry = (id: string, over: Partial<WorkspaceEntry> = {}): WorkspaceEntry => ({
  id, name: id, ltwPath: null, dirty: false, autoSavePath: null, lastAutoSaveAt: null, ...over,
});

let created: WorkspaceStore[] = [];
function build(fakes: Fakes, extra: Partial<Parameters<typeof createWorkspaceStore>[0]> = {}): WorkspaceStore {
  const s = createWorkspaceStore({
    sessions: fakes.sessions,
    actions: fakes.actions,
    storage: fakes.storage,
    autoSaveDebounceMs: 50,
    ...extra,
  });
  created.push(s);
  return s;
}

beforeEach(() => {
  vi.clearAllMocks();
  listeners.list.length = 0;
  listeners.auto.length = 0;
  listeners.restored.length = 0;
  listeners.agentLoad.length = 0;
  unlistened.length = 0;
  created = [];
  getAppStateMock.mockResolvedValue(appState([], null));
  saveAppStateMock.mockResolvedValue();
  saveWorkspaceV4Mock.mockResolvedValue();
  autoSaveWorkspaceMock.mockResolvedValue('C:/appdata/workspaces/ws-1.ltw');
  beginSwitchMock.mockResolvedValue();
  syncWorkspaceEnvelopeMock.mockResolvedValue(undefined);
  restoreSessionMock.mockResolvedValue();
  setWorkspaceAnalysesMock.mockResolvedValue();
  startupFileMock.mockResolvedValue(null);
  setUnopenedMock.mockResolvedValue();
  loadWorkspaceV4Mock.mockResolvedValue(ltw());
});

afterEach(() => {
  for (const s of created) s.dispose();
  vi.useRealTimers();
});

// ── hydration ────────────────────────────────────────────────────────────────

describe('hydrate', () => {
  it('creates a default workspace when disk and memory are both empty', async () => {
    const store = build(makeFakes());
    await store.hydrate();
    expect(store.list()).toHaveLength(1);
    expect(store.activeId()).toBe(store.list()[0]!.id);
    expect(saveAppStateMock).toHaveBeenCalledTimes(1);
  });

  it('takes the disk list and active id when disk is non-empty', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a'), entry('b')], 'b'));
    const store = build(makeFakes());
    await store.hydrate();
    expect(store.list().map((w) => w.id)).toEqual(['a', 'b']);
    expect(store.activeId()).toBe('b');
    // Disk was authoritative — no write-back.
    expect(saveAppStateMock).not.toHaveBeenCalled();
  });

  it('a re-hydrate does not move the active workspace out from under the open sessions', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a'), entry('b')], 'a'));
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await Promise.resolve();
    await store.switchWorkspace('b');
    await fakes.actions.openPath('b1.log');

    // Disk still names 'a' (the frontend's app-state write is fire-and-forget,
    // and the rename path re-reads the whole file). Adopting it here would
    // leave this window "in" 'a' with 'b's sessions on screen, then autosave
    // them into 'a'.
    listeners.list.forEach((cb) => cb({ workspaceId: 'a', action: 'renamed' }));
    await vi.waitFor(() => expect(getAppStateMock.mock.calls.length).toBeGreaterThan(1));
    expect(store.activeId()).toBe('b');
  });

  it('follows disk when the in-memory active workspace no longer exists', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a')], 'a'));
    const store = build(makeFakes());
    await store.hydrate();
    await Promise.resolve();
    getAppStateMock.mockResolvedValue(appState([entry('b')], 'b'));
    listeners.list.forEach((cb) => cb({ workspaceId: 'b', action: 'renamed' }));
    await vi.waitFor(() => expect(store.activeId()).toBe('b'));
  });
});

// ── explicit open ────────────────────────────────────────────────────────────

describe('openWorkspace', () => {
  it('applies the .ltw layout and restores sessions in manifest order', async () => {
    const applied: SolidLayout[] = [];
    const shellLayout: ShellLayoutPort = {
      read: () => ({
        columns: {}, collapsed: [], tabs: [], activeTab: null,
        split: { active: false, secondarySessionId: null, ratio: 0.5 },
      }),
      apply: (l) => applied.push(l),
    };
    const saved: SolidLayout = {
      columns: { navigator: 333 }, collapsed: ['presence'], tabs: ['a.log', 'b.log'], activeTab: 'b.log',
      split: { active: true, secondarySessionId: 'a.log', ratio: 0.4 },
    };
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('a.log'), manifestSession('b.log'), manifestSession('c.log')],
      sessionData: [emptySessionData(), emptySessionData(), emptySessionData()],
      layout: writeSolidLayout({ leftPaneWidth: 260 }, saved),
    }));

    const fakes = makeFakes();
    const store = build(fakes, { shellLayout });
    await store.hydrate();
    await store.openWorkspace('C:/ws/wifi.ltw');

    expect(fakes.opened).toEqual(['a.log', 'b.log', 'c.log']);
    expect(applied).toEqual([saved]);
    expect(store.active()?.name).toBe('wifi-debug');
    expect(store.active()?.filePath).toBe('C:/ws/wifi.ltw');
    // One restore_workspace_session per manifest entry that produced a session.
    expect(restoreSessionMock).toHaveBeenCalledTimes(3);
  });

  it('closes what is already open before replaying the manifest', async () => {
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await fakes.actions.openPath('stale.log');
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('fresh.log')], sessionData: [emptySessionData()],
    }));
    await store.openWorkspace('C:/ws/x.ltw');
    expect(fakes.closed).toEqual(['sess-1']);
    expect(fakes.opened).toEqual(['stale.log', 'fresh.log']);
  });

  it('keeps a failed reopen as a warning naming the file until dismissed', async () => {
    const fakes = makeFakes();
    const realOpen = fakes.actions.openPath;
    fakes.actions.openPath = (path) =>
      path === 'E:/usb/gone.log'
        ? Promise.reject(new Error('Failed to read metadata for E:/usb/gone.log: os error 3'))
        : realOpen(path);
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('E:/usb/gone.log'), manifestSession('c.log')],
      sessionData: [emptySessionData(), emptySessionData()],
    }));
    const store = build(fakes);
    await store.hydrate();
    await store.openWorkspace('C:/ws/x.ltw');

    // The surviving session still opens; the missing one is reported, not
    // swallowed — the reopen failure itself, then the pairing step's note that
    // the file's bookmarks/analyses stayed in the .ltw rather than landing on
    // another session.
    expect(fakes.opened).toEqual(['c.log']);
    expect(store.warnings()).toHaveLength(2);
    expect(store.warnings()[0]).toContain('E:/usb/gone.log');
    expect(store.warnings()[0]).toContain('os error 3');
    expect(store.warnings()[1]).toMatch(/E:\/usb\/gone.log .* artifacts were skipped/);

    store.clearWarnings();
    expect(store.warnings()).toEqual([]);
  });

  it('adds a list entry for the opened .ltw instead of re-pointing the active one', async () => {
    getAppStateMock.mockResolvedValue(appState(
      [entry('a', { ltwPath: 'C:/a.ltw', autoSavePath: 'C:/appdata/a.ltw', lastAutoSaveAt: 111 })],
      'a',
    ));
    loadWorkspaceV4Mock.mockResolvedValue(ltw({ workspaceId: 'ws-b', workspaceName: 'battery' }));
    const store = build(makeFakes());
    await store.hydrate();

    await store.openWorkspace('C:/ws/b.ltw');

    // The workspace that was active survives, with its own path and auto-save
    // bookkeeping intact — re-pointing it dropped it from Recent workspaces and
    // left the opened file wearing the old workspace's auto-save timestamp.
    expect(store.list().map((w) => w.id)).toEqual(['a', 'ws-b']);
    const [a, b] = store.list();
    expect(a!.filePath).toBe('C:/a.ltw');
    expect(a!.autoSavePath).toBe('C:/appdata/a.ltw');
    expect(a!.lastAutoSaveAt).toBe(111);
    expect(store.activeId()).toBe('ws-b');
    expect(b!.name).toBe('battery');
    expect(b!.filePath).toBe('C:/ws/b.ltw');
    expect(b!.autoSavePath).toBeNull();
    expect(b!.lastAutoSaveAt).toBeNull();
  });

  it('reopening the same .ltw reuses its entry rather than growing a duplicate', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a')], 'a'));
    loadWorkspaceV4Mock.mockResolvedValue(ltw({ workspaceId: 'ws-b', workspaceName: 'battery' }));
    const store = build(makeFakes());
    await store.hydrate();
    await store.openWorkspace('C:/ws/b.ltw');
    await store.openWorkspace('C:/ws/b.ltw');
    expect(store.list().map((w) => w.id)).toEqual(['a', 'ws-b']);
  });

  it('hands the .ltw editor tabs to W9 rather than applying them itself', async () => {
    const tabs = [{ label: 'notes', content: '# hi', viewMode: 'editor', wordWrap: false, filePath: null }];
    loadWorkspaceV4Mock.mockResolvedValue(ltw({ editorTabs: tabs }));
    const store = build(makeFakes());
    await store.hydrate();
    await store.openWorkspace('C:/ws/x.ltw');
    expect(store.pendingEditorTabs()).toEqual(tabs);
    expect(store.takePendingEditorTabs()).toEqual(tabs);
    expect(store.pendingEditorTabs()).toEqual([]);
  });
});

// ── save ─────────────────────────────────────────────────────────────────────

describe('saveWorkspace', () => {
  it('writes the namespaced blob and the app-state payload', async () => {
    const current: SolidLayout = {
      columns: { navigator: 280 }, collapsed: [], tabs: ['a.log'], activeTab: 'a.log',
      split: { active: false, secondarySessionId: null, ratio: 0.5 },
    };
    loadWorkspaceV4Mock.mockResolvedValue(ltw({ layout: { leftPaneWidth: 260, centerTree: { type: 'leaf' } } }));
    const store = build(makeFakes(), {
      shellLayout: { read: () => current, apply: () => undefined },
      getEditorTabs: () => [],
      getPipelineChain: () => ({ chain: ['__pii_anonymizer'], disabledIds: ['x'] }),
    });
    await store.hydrate();
    await store.openWorkspace('C:/ws/x.ltw');
    saveAppStateMock.mockClear();

    await store.saveWorkspace();

    const options = saveWorkspaceV4Mock.mock.calls[0]![0] as Record<string, unknown>;
    expect(options.destPath).toBe('C:/ws/x.ltw');
    expect(options.pipelineChain).toEqual(['__pii_anonymizer']);
    expect(options.disabledChainIds).toEqual(['x']);
    // React's keys from the loaded blob survive the Solid save.
    expect(options.layout).toEqual({
      leftPaneWidth: 260,
      centerTree: { type: 'leaf' },
      solid: { v: 1, ...current },
    });
    // The opened `.ltw` has its own entry (it does not displace the workspace
    // that was active), so read the one the save actually targeted.
    const state = saveAppStateMock.mock.calls[0]![0];
    const saved = state.workspaces.find((w) => w.id === state.activeWorkspaceId);
    expect(saved!.ltwPath).toBe('C:/ws/x.ltw');
    expect(saved!.dirty).toBe(false);
  });

  it("keeps React's layout keys after a startup restore that trusted the mirror", async () => {
    // The mirror holds tabs, so the .ltw view state is NOT applied on startup;
    // the loaded blob must still be the base of the next save.
    getAppStateMock.mockResolvedValue(appState([entry('a', { ltwPath: 'C:/a.ltw' })], 'a'));
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('a.log')], sessionData: [emptySessionData()],
      layout: { leftPaneWidth: 260, centerTree: { type: 'leaf' }, bottomPaneTab: 'timeline' },
    }));
    const fakes = makeFakes();
    fakes.store[SOLID_MIRROR_KEY] = JSON.stringify({
      activeWorkspaceId: 'a', tabPaths: ['a.log'], activeTabPath: 'a.log',
    });
    const current: SolidLayout = {
      columns: {}, collapsed: [], tabs: ['a.log'], activeTab: 'a.log',
      split: { active: false, secondarySessionId: null, ratio: 0.5 },
    };
    const store = build(fakes, { shellLayout: { read: () => current, apply: () => undefined } });
    await store.hydrate();
    await store.startupRestore();

    await store.saveWorkspace();

    const options = saveWorkspaceV4Mock.mock.calls[0]![0] as Record<string, unknown>;
    expect(options.layout).toEqual({
      leftPaneWidth: 260,
      centerTree: { type: 'leaf' },
      bottomPaneTab: 'timeline',
      solid: { v: 1, ...current },
    });
  });

  it("does not write one workspace's React layout keys into the next workspace's file", async () => {
    // The blob is remembered from the `.ltw` a workspace was opened with, and
    // "New workspace" loads no `.ltw` at all — so without a reset the fresh
    // workspace's first save stamps the previous workspace's pane tree and tab
    // selections into its own file.
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      layout: { leftPaneWidth: 260, centerTree: { type: 'leaf' }, rightPaneTab: 'analyses' },
    }));
    const current: SolidLayout = {
      columns: {}, collapsed: [], tabs: [], activeTab: null,
      split: { active: false, secondarySessionId: null, ratio: 0.5 },
    };
    const store = build(makeFakes(), { shellLayout: { read: () => current, apply: () => undefined } });
    await store.hydrate();
    await store.openWorkspace('C:/ws/a.ltw');

    await store.newWorkspace();
    await store.saveWorkspace();

    const options = autoSaveWorkspaceMock.mock.calls[0]![0];
    expect(options.layout).toEqual({ solid: { v: 1, ...current } });
  });

  it('drops the remembered blob when switching into a workspace that has no .ltw', async () => {
    getAppStateMock.mockResolvedValue(
      appState([entry('a', { ltwPath: 'C:/a.ltw' }), entry('b')], 'a'),
    );
    loadWorkspaceV4Mock.mockResolvedValue(ltw({ layout: { leftPaneWidth: 260 } }));
    const current: SolidLayout = {
      columns: {}, collapsed: [], tabs: [], activeTab: null,
      split: { active: false, secondarySessionId: null, ratio: 0.5 },
    };
    const store = build(makeFakes(), { shellLayout: { read: () => current, apply: () => undefined } });
    await store.hydrate();
    await store.startupRestore();

    await store.switchWorkspace('b');
    await store.saveWorkspace();

    const options = autoSaveWorkspaceMock.mock.calls[0]![0];
    expect(options.layout).toEqual({ solid: { v: 1, ...current } });
  });

  it('auto-saves to the app-data dir when the workspace has no path', async () => {
    const store = build(makeFakes());
    await store.hydrate();
    await store.saveWorkspace();
    expect(saveWorkspaceV4Mock).not.toHaveBeenCalled();
    expect(autoSaveWorkspaceMock).toHaveBeenCalledTimes(1);
    expect(store.active()?.autoSavePath).toBe('C:/appdata/workspaces/ws-1.ltw');
  });

  it('mirrors the open tab paths to localStorage for crash recovery', async () => {
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await fakes.actions.openPath('a.log');
    await fakes.actions.openPath('b.log');
    await store.saveWorkspace();
    const mirror = JSON.parse(fakes.store[SOLID_MIRROR_KEY]!) as Record<string, unknown>;
    expect(mirror.tabPaths).toEqual(['a.log', 'b.log']);
    expect(mirror.activeTabPath).toBe('a.log');
  });
});

// ── autosave guards ──────────────────────────────────────────────────────────

describe('autoSave', () => {
  it('does nothing when the workspace is not dirty', async () => {
    const store = build(makeFakes());
    await store.hydrate();
    await store.autoSave();
    expect(saveWorkspaceV4Mock).not.toHaveBeenCalled();
    expect(autoSaveWorkspaceMock).not.toHaveBeenCalled();
  });

  it('does nothing when there is no active workspace', async () => {
    const store = build(makeFakes());
    await store.autoSave();
    expect(autoSaveWorkspaceMock).not.toHaveBeenCalled();
  });

  it('markMutated arms a debounce that collapses a burst into one save', async () => {
    vi.useFakeTimers();
    const store = build(makeFakes());
    await store.hydrate();

    store.markMutated();
    store.markMutated();
    store.markMutated();
    expect(store.dirty()).toBe(true);
    expect(autoSaveWorkspaceMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(49);
    expect(autoSaveWorkspaceMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(autoSaveWorkspaceMock).toHaveBeenCalledTimes(1);
    expect(store.dirty()).toBe(false);
  });

  it('opening or closing a session outside a restore marks the workspace dirty and autosaves', async () => {
    vi.useFakeTimers();
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    expect(store.dirty()).toBe(false);

    // The user's dialog, an agent's open_file, a session-closed echo — all land
    // in `sessions.order()`; the manifest is that list, so each must autosave.
    const id = await fakes.actions.openPath('fresh.log');
    expect(store.dirty()).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(autoSaveWorkspaceMock).toHaveBeenCalledTimes(1);
    expect(store.dirty()).toBe(false);

    await fakes.actions.close(id);
    expect(store.dirty()).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(autoSaveWorkspaceMock).toHaveBeenCalledTimes(2);
  });

  it('a restore or a workspace switch changes membership without dirtying anything', async () => {
    vi.useFakeTimers();
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('a.log')], sessionData: [emptySessionData()],
    }));
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await store.openWorkspace('C:/ws/a.ltw');
    expect(fakes.opened).toEqual(['a.log']);
    expect(store.dirty()).toBe(false);

    await store.newWorkspace(); // tears the restored session down
    expect(fakes.closed).toEqual(['sess-1']);
    await vi.advanceTimersByTimeAsync(100);
    expect(store.list().every((w) => !w.dirty)).toBe(true);
    expect(autoSaveWorkspaceMock).not.toHaveBeenCalled();
  });

  it('is suppressed while a restore is in flight', async () => {
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('a.log')], sessionData: [emptySessionData()],
    }));
    const fakes = makeFakes();
    const store = build(fakes, {
      actions: {
        close: fakes.actions.close,
        openPath: (p: string) => {
          // A restore legitimately produces mutations as each session lands.
          store.markMutated();
          return fakes.actions.openPath(p);
        },
      },
    } as never);
    await store.hydrate();
    await store.openWorkspace('C:/ws/x.ltw');
    expect(store.dirty()).toBe(false);
  });
});

// ── switch ───────────────────────────────────────────────────────────────────

describe('switchWorkspace', () => {
  it('arms the backend switch, closes every session, then opens the target', async () => {
    getAppStateMock.mockResolvedValue(
      appState([entry('a', { ltwPath: 'C:/a.ltw' }), entry('b', { ltwPath: 'C:/b.ltw' })], 'a'),
    );
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('b1.log')], sessionData: [emptySessionData()],
    }));
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await fakes.actions.openPath('a1.log');

    await store.switchWorkspace('b');

    expect(beginSwitchMock).toHaveBeenCalledTimes(1);
    expect(fakes.closed).toEqual(['sess-1']);
    expect(loadWorkspaceV4Mock).toHaveBeenCalledWith('C:/b.ltw');
    expect(fakes.opened).toEqual(['a1.log', 'b1.log']);
    expect(store.activeId()).toBe('b');
  });

  it('surfaces a failed load and stays in the current workspace, sessions open', async () => {
    getAppStateMock.mockResolvedValue(
      appState([entry('a', { ltwPath: 'C:/a.ltw' }), entry('b', { ltwPath: 'C:/missing.ltw' })], 'a'),
    );
    loadWorkspaceV4Mock.mockRejectedValue(new Error('NOT_FOUND: C:/missing.ltw'));
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await fakes.actions.openPath('a1.log');

    await expect(store.switchWorkspace('b')).rejects.toThrow('NOT_FOUND');
    expect(fakes.closed).toEqual([]);
    expect(store.activeId()).toBe('a');

    // The defect this pins: 'b' used to be active by now, so the next save
    // wrote whatever was open over the file that could not be read.
    await fakes.actions.openPath('a2.log');
    await store.autoSave();
    expect(saveWorkspaceV4Mock.mock.calls.map(([o]) => o.destPath)).toEqual(['C:/a.ltw']);
  });

  it('is a no-op for the already-active workspace', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a')], 'a'));
    const store = build(makeFakes());
    await store.hydrate();
    await store.switchWorkspace('a');
    expect(beginSwitchMock).not.toHaveBeenCalled();
  });

  it('flushes the dirty outgoing workspace before arming the switch and tearing it down', async () => {
    // React's `runTransition` calls this ordering load-bearing: the frontend
    // half of the payload (the Solid layout blob, the editor tabs) is written
    // only by this save, so cancelling it instead of flushing loses it.
    const order: string[] = [];
    getAppStateMock.mockResolvedValue(
      appState([entry('a', { ltwPath: 'C:/a.ltw' }), entry('b')], 'a'),
    );
    saveWorkspaceV4Mock.mockImplementation(() => { order.push('save'); return Promise.resolve(); });
    beginSwitchMock.mockImplementation(() => { order.push('begin-switch'); return Promise.resolve(); });
    const fakes = makeFakes();
    const realClose = fakes.actions.close;
    fakes.actions.close = (id) => { order.push('close'); return realClose(id); };
    const store = build(fakes);
    await store.hydrate();
    await fakes.actions.openPath('a1.log');
    expect(store.dirty()).toBe(true);

    await store.switchWorkspace('b');

    expect(order).toEqual(['save', 'begin-switch', 'close']);
    expect(store.list().find((w) => w.id === 'a')!.dirty).toBe(false);
  });

  it('does not prompt when the flush saved the outgoing workspace', async () => {
    getAppStateMock.mockResolvedValue(
      appState([entry('a', { ltwPath: 'C:/a.ltw' }), entry('b')], 'a'),
    );
    const confirmDiscard = vi.fn(() => true);
    const fakes = makeFakes();
    const store = build(fakes, { confirmDiscard });
    await store.hydrate();
    await fakes.actions.openPath('a1.log');
    await store.switchWorkspace('b');
    expect(confirmDiscard).not.toHaveBeenCalled();
    expect(store.activeId()).toBe('b');
  });

  it('asks before discarding state the flush could not save, and a refusal aborts the switch', async () => {
    getAppStateMock.mockResolvedValue(
      appState([entry('a', { ltwPath: 'C:/a.ltw' }), entry('b')], 'a'),
    );
    saveWorkspaceV4Mock.mockRejectedValue(new Error('EACCES: C:/a.ltw'));
    const confirmDiscard = vi.fn(() => false);
    const fakes = makeFakes();
    const store = build(fakes, { confirmDiscard });
    await store.hydrate();
    await fakes.actions.openPath('a1.log');

    await store.switchWorkspace('b');

    expect(confirmDiscard).toHaveBeenCalledTimes(1);
    expect(store.activeId()).toBe('a');
    expect(beginSwitchMock).not.toHaveBeenCalled();
    expect(fakes.closed).toEqual([]);
  });
});

// ── an agent's workspace load ────────────────────────────────────────────────

describe('agent workspace load', () => {
  const event = (over: Partial<WorkspaceAgentLoadEvent>): WorkspaceAgentLoadEvent => ({
    phase: 'started', workspaceId: null, workspaceName: 'B', ltwPath: null,
    editorTabs: [], layout: null, warnings: [], ...over,
  });
  const emit = (over: Partial<WorkspaceAgentLoadEvent>): void => {
    for (const cb of listeners.agentLoad) cb(event(over));
  };

  async function inWorkspaceA(): Promise<{ fakes: Fakes; store: WorkspaceStore }> {
    getAppStateMock.mockResolvedValue(appState([entry('a', { ltwPath: 'C:/a.ltw' })], 'a'));
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await fakes.actions.openPath('a1.log');
    return { fakes, store };
  }

  it('moves to the loaded workspace without saving its sessions into the old one', async () => {
    vi.useFakeTimers();
    const { fakes, store } = await inWorkspaceA();

    emit({ phase: 'started' });
    await fakes.actions.close('sess-1');
    await fakes.actions.openPath('b1.log');
    await vi.advanceTimersByTimeAsync(500);
    expect(saveWorkspaceV4Mock).not.toHaveBeenCalled();

    emit({ phase: 'finished', workspaceId: 'b', ltwPath: 'C:/b.ltw', layout: { leftPaneWidth: 260 } });
    expect(store.activeId()).toBe('b');
    expect(store.dirty()).toBe(false);
    expect(store.list().map((w) => [w.id, w.filePath])).toEqual([['a', 'C:/a.ltw'], ['b', 'C:/b.ltw']]);

    // Later edits autosave again, into B, keeping the layout keys B came with.
    await fakes.actions.openPath('b2.log');
    await vi.advanceTimersByTimeAsync(500);
    expect(saveWorkspaceV4Mock).toHaveBeenCalledTimes(1);
    const saved = saveWorkspaceV4Mock.mock.calls[0]![0];
    expect(saved).toMatchObject({ workspaceId: 'b', destPath: 'C:/b.ltw' });
    expect(saved.layout).toMatchObject({ leftPaneWidth: 260 });
  });

  it('shows what did not reopen', async () => {
    const { store } = await inWorkspaceA();
    emit({ phase: 'started' });
    emit({ phase: 'finished', workspaceId: 'copy', warnings: ['Failed to reopen "gone.log": NOT_FOUND'] });
    expect(store.warnings()).toEqual(['Failed to reopen "gone.log": NOT_FOUND']);
    expect(store.active()!.filePath).toBeNull();
  });

  it('a load that was cut short leaves neither workspace to be saved over', async () => {
    const { fakes, store } = await inWorkspaceA();
    emit({ phase: 'started' });
    emit({ phase: 'finished' });
    expect(store.activeId()).not.toBe('a');
    expect(store.warnings()[0]).toContain('did not finish');

    await fakes.actions.openPath('x.log');
    await store.autoSave();
    expect(saveWorkspaceV4Mock).not.toHaveBeenCalled();
    expect(autoSaveWorkspaceMock).toHaveBeenCalledTimes(1);
  });
});

// ── rename / delete / list events ────────────────────────────────────────────

describe('rename and delete', () => {
  it('rename goes through the B3 wrapper and adopts the returned name', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a', { name: 'old' })], 'a'));
    renameMock.mockResolvedValue(entry('a', { name: 'new' }));
    const store = build(makeFakes());
    await store.hydrate();
    await store.rename('a', 'new');
    expect(renameMock).toHaveBeenCalledWith({ workspaceId: 'a', newName: 'new' });
    expect(store.list()[0]!.name).toBe('new');
  });

  it('delete forwards deleteFile/force and drops the entry', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a'), entry('b')], 'a'));
    deleteMock.mockResolvedValue();
    const store = build(makeFakes());
    await store.hydrate();
    await store.delete('a', { deleteFile: true, force: true });
    expect(deleteMock).toHaveBeenCalledWith({ workspaceId: 'a', deleteFile: true, force: true });
    expect(store.list().map((w) => w.id)).toEqual(['b']);
    // Mirrors the backend: a forced delete of the active workspace leaves no
    // active id rather than promoting an unloaded neighbour.
    expect(store.activeId()).toBeNull();
  });

  it('reconciles the list when workspace-list-changed reports a delete', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a'), entry('b')], 'a'));
    const fakes = makeFakes();
    fakes.store[widthsStorageKey('a')] = JSON.stringify({ navigator: 320 });
    fakes.store[collapsedStorageKey('a')] = JSON.stringify(['details']);
    const store = build(fakes);
    await store.hydrate();
    await Promise.resolve();
    listeners.list.forEach((cb) => cb({ workspaceId: 'a', action: 'deleted' }));
    expect(store.list().map((w) => w.id)).toEqual(['b']);
    expect(store.activeId()).toBe('b');
    // A delete from elsewhere (an agent, another window) leaks the same dead
    // widths and collapsed keys as a local one.
    expect(fakes.store[widthsStorageKey('a')]).toBeUndefined();
    expect(fakes.store[collapsedStorageKey('a')]).toBeUndefined();
  });

  it("removes the workspace's shell region widths and collapsed columns when it is deleted", async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a'), entry('b')], 'a'));
    deleteMock.mockResolvedValue();
    const fakes = makeFakes();
    fakes.store[widthsStorageKey('a')] = JSON.stringify({ navigator: 320 });
    fakes.store[widthsStorageKey('b')] = JSON.stringify({ navigator: 300 });
    fakes.store[collapsedStorageKey('a')] = JSON.stringify(['presence']);
    fakes.store[collapsedStorageKey('b')] = JSON.stringify(['analyses']);
    const store = build(fakes);
    await store.hydrate();
    await store.delete('a', { force: true });
    // Nothing else owns `logtapper-shell-widths:<id>` /
    // `logtapper-shell-collapsed:<id>` or expires it.
    expect(fakes.store[widthsStorageKey('a')]).toBeUndefined();
    expect(fakes.store[collapsedStorageKey('a')]).toBeUndefined();
    expect(fakes.store[widthsStorageKey('b')]).toBeDefined();
    expect(fakes.store[collapsedStorageKey('b')]).toBeDefined();
  });

  it('re-hydrates from disk when workspace-list-changed reports a rename', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a', { name: 'old' })], 'a'));
    const store = build(makeFakes());
    await store.hydrate();
    await Promise.resolve();
    getAppStateMock.mockResolvedValue(appState([entry('a', { name: 'renamed' })], 'a'));
    listeners.list.forEach((cb) => cb({ workspaceId: 'a', action: 'renamed' }));
    await vi.waitFor(() => expect(store.list()[0]!.name).toBe('renamed'));
  });
});

// ── startup restore ──────────────────────────────────────────────────────────

describe('startupRestore', () => {
  it('unions the mirror with the .ltw manifest', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a', { ltwPath: 'C:/a.ltw' })], 'a'));
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('from-manifest.log')], sessionData: [emptySessionData()],
    }));
    const fakes = makeFakes();
    fakes.store[SOLID_MIRROR_KEY] = JSON.stringify({
      activeWorkspaceId: 'a', tabPaths: ['opened-later.log'], activeTabPath: 'opened-later.log',
    });
    const store = build(fakes);
    await store.hydrate();
    await store.startupRestore();
    expect(fakes.opened.sort()).toEqual(['from-manifest.log', 'opened-later.log']);
  });

  it('opens the CLI startup file first, then restores the whole workspace with it', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a', { ltwPath: 'C:/a.ltw' })], 'a'));
    startupFileMock.mockResolvedValue('D:/dropped.log');
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('from-manifest.log')], sessionData: [emptySessionData()],
    }));
    const fakes = makeFakes();
    fakes.store[SOLID_MIRROR_KEY] = JSON.stringify({
      activeWorkspaceId: 'a', tabPaths: ['mirrored.log'], activeTabPath: 'mirrored.log',
    });
    const store = build(fakes);
    await store.hydrate();
    await store.startupRestore();
    // `consumeStartupFile()` takes the backend value once per process, so a
    // double-clicked file that is not opened here is lost for good. It leads,
    // and the workspace it joins follows: a manifest entry left out here would
    // be missing from the next autosave.
    expect(fakes.opened).toEqual(['D:/dropped.log', 'mirrored.log', 'from-manifest.log']);
  });

  it('a CLI startup file does not cost the workspace its bookmarks and chains', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a', { ltwPath: 'C:/a.ltw' })], 'a'));
    startupFileMock.mockResolvedValue('D:/second.log');
    const data = (id: string): ReturnType<typeof emptySessionData> => ({
      ...emptySessionData(), bookmarks: [{ id } as never], activeProcessorIds: [`chain-${id}`] as never[],
    });
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('D:/first.log'), manifestSession('D:/second.log')],
      sessionData: [data('bm-first'), data('bm-second')],
    }));
    const fakes = makeFakes();
    fakes.store[SOLID_MIRROR_KEY] = JSON.stringify({
      activeWorkspaceId: 'a', tabPaths: ['D:/first.log', 'D:/second.log'], activeTabPath: 'D:/first.log',
    });
    const store = build(fakes);
    await store.hydrate();
    await store.startupRestore();

    // The double-clicked file is one the workspace already holds: it leads,
    // and each session still gets its own artifacts.
    expect(fakes.opened).toEqual(['D:/second.log', 'D:/first.log']);
    const restored = restoreSessionMock.mock.calls.map(([o]) => o as { sessionId: string; bookmarks: { id: string }[]; activeProcessorIds: string[] });
    expect(restored.map((o) => [o.sessionId, o.bookmarks[0]!.id, o.activeProcessorIds[0]])).toEqual([
      ['sess-1', 'bm-second', 'chain-bm-second'],
      ['sess-2', 'bm-first', 'chain-bm-first'],
    ]);
  });

  it('an unreadable .ltw at startup is reported and never saved over', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a', { ltwPath: 'X:/offline.ltw' })], 'a'));
    loadWorkspaceV4Mock.mockRejectedValue(new Error('unreadable'));
    const fakes = makeFakes();
    fakes.store[SOLID_MIRROR_KEY] = JSON.stringify({
      activeWorkspaceId: 'a', tabPaths: ['open.log'], activeTabPath: 'open.log',
    });
    const store = build(fakes);
    await store.hydrate();
    await store.startupRestore();

    // The user keeps their open logs and is told what happened.
    expect(fakes.opened).toEqual(['open.log']);
    expect(store.warnings()[0]).toContain('X:/offline.ltw');
    // 'a' is still listed, pointing at its file, but it is not what is active.
    expect(store.list().find((w) => w.id === 'a')!.filePath).toBe('X:/offline.ltw');
    expect(store.activeId()).not.toBe('a');

    await fakes.actions.openPath('another.log');
    await store.autoSave();
    expect(saveWorkspaceV4Mock).not.toHaveBeenCalled();
    expect(autoSaveWorkspaceMock.mock.calls[0]![0].workspaceId).toBe(store.activeId());
    // Nor may a backend flush: no envelope may point at the unread file.
    expect(syncWorkspaceEnvelopeMock.mock.calls.every(([o]) => o.workspaceId !== 'a')).toBe(true);
  });

  it('does not open the CLI startup file twice when the mirror already holds it', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a', { ltwPath: 'C:/a.ltw' })], 'a'));
    startupFileMock.mockResolvedValue('D:/dropped.log');
    const fakes = makeFakes();
    fakes.store[SOLID_MIRROR_KEY] = JSON.stringify({
      // Same file, as the mirror would have spelled it on Windows.
      activeWorkspaceId: 'a', tabPaths: ['D:\\Dropped.log'], activeTabPath: 'D:\\Dropped.log',
    });
    const store = build(fakes);
    await store.hydrate();
    await store.startupRestore();
    expect(fakes.opened).toEqual(['D:\\Dropped.log']);
  });

  it("keeps React's layout keys when a CLI startup file won", async () => {
    // The first save after a double-click start must read-modify-write the
    // file's blob rather than stripping React's keys.
    getAppStateMock.mockResolvedValue(appState([entry('a', { ltwPath: 'C:/a.ltw' })], 'a'));
    startupFileMock.mockResolvedValue('D:/dropped.log');
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('from-manifest.log')], sessionData: [emptySessionData()],
      layout: { leftPaneWidth: 260, centerTree: { type: 'leaf' } },
    }));
    const current: SolidLayout = {
      columns: {}, collapsed: [], tabs: ['D:/dropped.log'], activeTab: 'D:/dropped.log',
      split: { active: false, secondarySessionId: null, ratio: 0.5 },
    };
    const store = build(makeFakes(), { shellLayout: { read: () => current, apply: () => undefined } });
    await store.hydrate();
    await store.startupRestore();

    await store.saveWorkspace();

    const options = saveWorkspaceV4Mock.mock.calls[0]![0] as Record<string, unknown>;
    expect(options.layout).toEqual({
      leftPaneWidth: 260,
      centerTree: { type: 'leaf' },
      solid: { v: 1, ...current },
    });
  });

  it('leaves the remembered blob alone when the startup-time .ltw read fails', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a', { ltwPath: 'C:/gone.ltw' })], 'a'));
    startupFileMock.mockResolvedValue('D:/dropped.log');
    loadWorkspaceV4Mock.mockRejectedValue(new Error('NOT_FOUND: C:/gone.ltw'));
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await expect(store.startupRestore()).resolves.toBeUndefined();
    expect(fakes.opened).toEqual(['D:/dropped.log']);
  });

  it('restores nothing and does not throw when there is no candidate at all', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a')], 'a'));
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await store.startupRestore();
    expect(fakes.opened).toEqual([]);
    expect(loadWorkspaceV4Mock).not.toHaveBeenCalled();
  });
});

// ── workspace artifacts: analyses and bookmarks ──────────────────────────────
//
// Repro for the 2026-09-17 data loss. Analyses are workspace-owned: the
// backend's `AppState::analyses` is what EVERY save snapshots into the `.ltw`'s
// top-level `analyses.json` — this store's `saveWorkspace`, the backend's
// debounced flush after a bookmark or chain edit, the exit flush. A restore
// that reads the file but never pushes its analyses back into that store
// leaves it empty after a restart, and the next save of any kind writes the
// emptiness over the file. React's `restoreCore` pushed them with
// `setWorkspaceAnalyses`; the Solid port had dropped the call.
//
// Bookmarks are session-owned (`sessions/{idx}/bookmarks.json`) and travel
// with `restore_workspace_session`, paired to the session each manifest entry
// produced — pinned here alongside, since both are what "the workspace came
// back" means to a user.

describe('workspace-owned analyses cross the restore', () => {
  const art = (id: string): AnalysisArtifact =>
    ({ id, title: `Analysis ${id}`, createdAt: 1, sections: [] }) as AnalysisArtifact;
  const ids = (a: AnalysisArtifact[]): string => a.map((x) => x.id).join(',');

  /** Records the order of the calls a restore interleaves, so a test can pin
   *  "analyses land before any session reopens" and "the outgoing workspace is
   *  cleared before the incoming one is read". */
  function recordOrder(fakes: Fakes): string[] {
    const order: string[] = [];
    setWorkspaceAnalysesMock.mockImplementation((a) => {
      order.push(`analyses:${ids(a)}`);
      return Promise.resolve();
    });
    beginSwitchMock.mockImplementation(() => {
      order.push('begin-switch');
      return Promise.resolve();
    });
    loadWorkspaceV4Mock.mockImplementation((p) => {
      order.push(`load:${p}`);
      return Promise.resolve(ltw({
        sessions: [manifestSession('in.log')], sessionData: [emptySessionData()], analyses: [art('in')],
      }));
    });
    const realOpen = fakes.actions.openPath;
    fakes.actions.openPath = (p) => {
      order.push(`open:${p}`);
      return realOpen(p);
    };
    return order;
  }

  it('startup restore pushes the .ltw analyses into the backend store before reopening any session', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a', { autoSavePath: 'C:/appdata/a.ltw' })], 'a'));
    const fakes = makeFakes();
    const order = recordOrder(fakes);
    const store = build(fakes);
    await store.hydrate();
    await store.startupRestore();
    expect(order).toEqual(['load:C:/appdata/a.ltw', 'analyses:in', 'open:in.log']);
  });

  it('a CLI startup file joins the workspace, so its analyses come back first', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a', { ltwPath: 'C:/a.ltw' })], 'a'));
    startupFileMock.mockResolvedValue('D:/dropped.log');
    const fakes = makeFakes();
    const order = recordOrder(fakes);
    const store = build(fakes);
    await store.hydrate();
    await store.startupRestore();
    expect(order).toEqual(['load:C:/a.ltw', 'analyses:in', 'open:D:/dropped.log', 'open:in.log']);
  });

  it('touches the store neither at startup with no candidate nor when the startup-time read fails', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a')], 'a'));
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await store.startupRestore();
    expect(setWorkspaceAnalysesMock).not.toHaveBeenCalled();

    getAppStateMock.mockResolvedValue(appState([entry('b', { ltwPath: 'C:/b.ltw' })], 'b'));
    loadWorkspaceV4Mock.mockRejectedValue(new Error('unreadable'));
    const second = build(makeFakes());
    await second.hydrate();
    await second.startupRestore();
    expect(setWorkspaceAnalysesMock).not.toHaveBeenCalled();
  });

  it('an explicit open clears the outgoing analyses inside the switch window, then installs the file\'s', async () => {
    const fakes = makeFakes();
    const order = recordOrder(fakes);
    const store = build(fakes);
    await store.hydrate();
    await fakes.actions.openPath('stale.log');
    order.length = 0;
    await store.openWorkspace('C:/ws/in.ltw');
    expect(order).toEqual(['load:C:/ws/in.ltw', 'begin-switch', 'analyses:', 'analyses:in', 'open:in.log']);
  });

  it('a switch reads the target first, then clears the outgoing analyses inside the switch window and installs the target\'s', async () => {
    getAppStateMock.mockResolvedValue(
      appState([entry('a', { ltwPath: 'C:/a.ltw' }), entry('b', { ltwPath: 'C:/b.ltw' })], 'a'),
    );
    const fakes = makeFakes();
    const order = recordOrder(fakes);
    const store = build(fakes);
    await store.hydrate();
    await fakes.actions.openPath('a1.log');
    order.length = 0;
    await store.switchWorkspace('b');
    expect(order).toEqual(['load:C:/b.ltw', 'begin-switch', 'analyses:', 'analyses:in', 'open:in.log']);
  });

  it('switching into a workspace that has no .ltw yet leaves the store cleared', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a', { ltwPath: 'C:/a.ltw' }), entry('b')], 'a'));
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await store.switchWorkspace('b');
    expect(setWorkspaceAnalysesMock).toHaveBeenCalledTimes(1);
    expect(setWorkspaceAnalysesMock).toHaveBeenCalledWith([]);
    expect(loadWorkspaceV4Mock).not.toHaveBeenCalled();
  });

  it('"New workspace" clears the store so the old analyses cannot land in the new file', async () => {
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await store.newWorkspace();
    expect(setWorkspaceAnalysesMock).toHaveBeenCalledTimes(1);
    expect(setWorkspaceAnalysesMock).toHaveBeenCalledWith([]);
  });

  it('a failed analyses restore is a warning naming the failure; the sessions still reopen', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a', { ltwPath: 'C:/a.ltw' })], 'a'));
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('a.log')], sessionData: [emptySessionData()], analyses: [art('x')],
    }));
    setWorkspaceAnalysesMock.mockRejectedValue(new Error('backend unavailable'));
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await expect(store.startupRestore()).resolves.toBeUndefined();
    expect(fakes.opened).toEqual(['a.log']);
    expect(store.warnings()).toEqual([
      'Failed to restore workspace analyses: Error: backend unavailable',
    ]);
  });
});

describe('session-owned bookmarks cross the restore', () => {
  it('forwards each manifest entry\'s bookmarks and processor ids to restore_workspace_session, paired to the session it produced', async () => {
    const crash = {
      id: 'bm-1', sessionId: 'stale-id-from-last-run', lineNumber: 41, label: 'crash site',
      note: '', createdBy: 'User', createdAt: 1,
    } as Bookmark;
    const wifi = { ...crash, id: 'bm-2', lineNumber: 90, label: 'wifi drop' } as Bookmark;
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('a.log'), manifestSession('b.log')],
      sessionData: [
        { bookmarks: [crash], analyses: [], activeProcessorIds: ['wifi-state'], disabledProcessorIds: [] },
        { bookmarks: [wifi], analyses: [], activeProcessorIds: [], disabledProcessorIds: ['battery'] },
      ],
    }));
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await store.openWorkspace('C:/ws/two.ltw');

    expect(fakes.opened).toEqual(['a.log', 'b.log']);
    expect(restoreSessionMock).toHaveBeenCalledTimes(2);
    expect(restoreSessionMock).toHaveBeenCalledWith({
      sessionId: 'sess-1', bookmarks: [crash], analyses: [], activeProcessorIds: ['wifi-state'], disabledProcessorIds: [],
    });
    expect(restoreSessionMock).toHaveBeenCalledWith({
      sessionId: 'sess-2', bookmarks: [wifi], analyses: [], activeProcessorIds: [], disabledProcessorIds: ['battery'],
    });
  });

  it('a manifest entry that fails to reopen keeps its bookmarks off every other session', async () => {
    const orphan = {
      id: 'bm-1', sessionId: 'x', lineNumber: 1, label: 'x', note: '', createdBy: 'User', createdAt: 1,
    } as Bookmark;
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('E:/usb/gone.log'), manifestSession('b.log')],
      sessionData: [
        { bookmarks: [orphan], analyses: [], activeProcessorIds: [], disabledProcessorIds: [] },
        emptySessionData(),
      ],
    }));
    const fakes = makeFakes();
    const realOpen = fakes.actions.openPath;
    fakes.actions.openPath = (path) =>
      path === 'E:/usb/gone.log' ? Promise.reject(new Error('os error 3')) : realOpen(path);
    const store = build(fakes);
    await store.hydrate();
    await store.openWorkspace('C:/ws/two.ltw');

    expect(restoreSessionMock).toHaveBeenCalledTimes(1);
    expect(restoreSessionMock).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-1', bookmarks: [] }));
  });
});

// ── logs that did not reopen ─────────────────────────────────────────────────

describe('logs that did not reopen stay in the workspace', () => {
  const GONE = 'E:/usb/gone.log';
  const goneData = { ...emptySessionData(), activeProcessorIds: ['proc-a'] };

  /** Workspace of `gone.log` and `c.log`, opened while `gone.log` is missing. */
  async function openWithoutUsb() {
    const fakes = makeFakes();
    const realOpen = fakes.actions.openPath;
    const drive = { mounted: false };
    fakes.actions.openPath = (path) =>
      path === GONE && !drive.mounted ? Promise.reject(new Error('os error 3')) : realOpen(path);
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession(GONE), manifestSession('c.log')],
      sessionData: [goneData, emptySessionData()],
    }));
    const store = build(fakes);
    await store.hydrate();
    await store.openWorkspace('C:/ws/x.ltw');
    return { fakes, store, drive };
  }

  it('hands the missing entry to the backend before anything can be saved', async () => {
    const { store } = await openWithoutUsb();
    expect(setUnopenedMock.mock.calls).toEqual([[[{ session: manifestSession(GONE), data: goneData }]]]);
    expect(setUnopenedMock.mock.invocationCallOrder[0]!)
      .toBeLessThan(syncWorkspaceEnvelopeMock.mock.invocationCallOrder.at(-1)!);
    expect(store.missingLogs()).toEqual([GONE]);
  });

  it('is told to the user when the backend could not take the entry', async () => {
    setUnopenedMock.mockRejectedValue(new Error('ipc down'));
    const { store } = await openWithoutUsb();
    expect(store.warnings().join('\n')).toMatch(/may be missing from the next save.*ipc down/);
  });

  it('is no longer listed as missing once the user opens it', async () => {
    const { fakes, store, drive } = await openWithoutUsb();
    drive.mounted = true;
    await fakes.actions.openPath(GONE);
    expect(store.missingLogs()).toEqual([]);
  });

  it('can be removed from the workspace, which then needs saving', async () => {
    const { store } = await openWithoutUsb();
    expect(store.dirty()).toBe(false);
    await store.dropMissingLogs();
    expect(setUnopenedMock).toHaveBeenLastCalledWith([]);
    expect(store.missingLogs()).toEqual([]);
    expect(store.dirty()).toBe(true);
  });

  it('sends nothing when every log reopened', async () => {
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('c.log')], sessionData: [emptySessionData()],
    }));
    const store = build(makeFakes());
    await store.hydrate();
    await store.openWorkspace('C:/ws/x.ltw');
    expect(setUnopenedMock).not.toHaveBeenCalled();
    expect(store.missingLogs()).toEqual([]);
  });
});

it('a restore reopens a log as the source type the user had chosen for it', async () => {
  loadWorkspaceV4Mock.mockResolvedValue(ltw({
    sessions: [{ ...manifestSession('odd.txt'), sourceTypeOverride: 'Kernel' }],
    sessionData: [emptySessionData()],
  }));
  const fakes = makeFakes();
  const openPath = vi.fn(fakes.actions.openPath);
  fakes.actions.openPath = openPath;
  const store = build(fakes);
  await store.hydrate();
  await store.openWorkspace('C:/ws/x.ltw');
  expect(openPath).toHaveBeenCalledWith('odd.txt', { sourceType: 'Kernel' });
});

// ── files the OS hands over ──────────────────────────────────────────────────

describe('double-clicked files', () => {
  const opens = (): string[] => loadWorkspaceV4Mock.mock.calls.map(([p]) => p);

  it('a .ltw the app was launched with opens as a workspace, not as a log', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('last', { ltwPath: 'C:/last.ltw' })], 'last'));
    startupFileMock.mockResolvedValue('C:/ws/Clicked.LTW');
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      workspaceId: 'clicked', sessions: [manifestSession('c.log')], sessionData: [emptySessionData()],
    }));
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await store.startupRestore();
    expect(opens()).toEqual(['C:/ws/Clicked.LTW']);
    expect(fakes.opened).toEqual(['c.log']);
    expect(store.active()!.filePath).toBe('C:/ws/Clicked.LTW');
  });

  it('an unreadable .ltw falls back to the last workspace and says so', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('last', { ltwPath: 'C:/last.ltw' })], 'last'));
    startupFileMock.mockResolvedValue('C:/broken.ltw');
    loadWorkspaceV4Mock.mockImplementation((p) => (p === 'C:/broken.ltw'
      ? Promise.reject(new Error('not a zip'))
      : Promise.resolve(ltw({ sessions: [manifestSession('c.log')], sessionData: [emptySessionData()] }))));
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await store.startupRestore();
    expect(fakes.opened).toEqual(['c.log']);
    expect(store.activeId()).toBe('last');
    expect(store.warnings()[0]).toMatch(/C:\/broken\.ltw.*not a zip/);
  });

  it('while the app runs, a .ltw replaces the workspace and anything else joins it', async () => {
    loadWorkspaceV4Mock.mockResolvedValue(ltw());
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await store.openFile('D:/a.log');
    await store.openFile('D:/b.lts');
    expect(fakes.opened).toEqual(['D:/a.log', 'D:/b.lts']);
    expect(fakes.closed).toEqual([]);
    await store.openFile('C:/ws/x.ltw');
    expect(opens()).toEqual(['C:/ws/x.ltw']);
    expect(fakes.closed).toHaveLength(2);
    expect(fakes.opened).toHaveLength(2);
  });
});

// ── backend envelope cache ───────────────────────────────────────────────────
//
// Repro for the "chain/bookmark edits don't autosave until a first explicit
// workspace save" bug: `autosave.rs::flush` skips until something calls
// `cache_envelope`, and this store previously reached it only through
// `saveWorkspace()` — which `autoSave()` only runs once the workspace is
// dirty. A backend-owned mutation (an agent's chain commit or bookmark add)
// never dirties the Solid store, so it had nothing to flush into until the
// user explicitly saved once. `pushEnvelope()` closes that gap.

describe('backend envelope cache (pushEnvelope)', () => {
  it('caches the envelope after an explicit open, with the exact field set saveWorkspace would send', async () => {
    loadWorkspaceV4Mock.mockResolvedValue(ltw({ workspaceId: 'ws-b', workspaceName: 'battery' }));
    const tabs = [{ label: 'n', content: '', viewMode: 'editor' as const, wordWrap: false, filePath: null }];
    const store = build(makeFakes(), {
      getEditorTabs: () => tabs,
      getPipelineChain: () => ({ chain: ['__pii_anonymizer'], disabledIds: ['x'] }),
    });
    await store.hydrate();

    await store.openWorkspace('C:/ws/b.ltw');

    expect(syncWorkspaceEnvelopeMock).toHaveBeenCalledTimes(1);
    expect(syncWorkspaceEnvelopeMock).toHaveBeenCalledWith({
      workspaceId: 'ws-b',
      workspaceName: 'battery',
      ltwPath: 'C:/ws/b.ltw',
      editorTabs: tabs,
      layout: {
        solid: {
          v: 1, columns: {}, collapsed: [], tabs: [], activeTab: null,
          split: { active: false, secondarySessionId: null, ratio: 0.5 },
        },
      },
      pipelineChain: ['__pii_anonymizer'],
      disabledChainIds: ['x'],
    });
  });

  it('adopts a session opened with no active workspace into a fresh default workspace', async () => {
    // The way a user reaches "no workspace": delete the active one from
    // workspace home with nothing open. `hydrate` alone never yields a null
    // active id while disk has a list, so go through the real path.
    getAppStateMock.mockResolvedValue(appState([entry('a')], 'a'));
    deleteMock.mockResolvedValue(undefined);
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await store.delete('a', { force: true });
    expect(store.activeId()).toBeNull();
    syncWorkspaceEnvelopeMock.mockClear();

    await fakes.actions.openPath('orphan.log');

    const adopted = store.active();
    expect(adopted).not.toBeNull();
    expect(adopted!.id).not.toBe('a');
    expect(adopted!.name).toBe('Untitled');
    expect(store.list().map((w) => w.id)).toEqual([adopted!.id]);
    expect(store.dirty()).toBe(true);
    expect(fakes.closed).toEqual([]);
    expect(syncWorkspaceEnvelopeMock).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: adopted!.id, ltwPath: null }),
    );
    // The open is workspace content: it autosaves into the adopted workspace.
    await vi.waitFor(() =>
      expect(autoSaveWorkspaceMock).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: adopted!.id })),
    );
  });

  it('"New workspace" after an adopted open leaves that file in the adopted workspace', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a')], 'a'));
    deleteMock.mockResolvedValue(undefined);
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await store.delete('a', { force: true });
    await fakes.actions.openPath('orphan.log');
    const adoptedId = store.activeId()!;

    await store.newWorkspace();

    // The adopted workspace survives with its file flushed; the new one is empty
    // and active, and the teardown closed the session as every switch does.
    expect(store.activeId()).not.toBe(adoptedId);
    expect(store.list().some((w) => w.id === adoptedId)).toBe(true);
    expect(autoSaveWorkspaceMock).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: adoptedId }));
    expect(fakes.closed).toEqual(['sess-1']);
  });

  it('a forced delete of the active workspace re-homes its still-open sessions', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a')], 'a'));
    deleteMock.mockResolvedValue(undefined);
    const fakes = makeFakes();
    const store = build(fakes);
    await store.hydrate();
    await fakes.actions.openPath('keep-me.log');

    await store.delete('a', { force: true });

    expect(store.activeId()).not.toBeNull();
    expect(store.activeId()).not.toBe('a');
    expect(store.list().map((w) => w.id)).toEqual([store.activeId()]);
    expect(fakes.closed).toEqual([]);
  });

  it('caches the envelope for a fresh "new workspace", keyed on its own fresh id', async () => {
    const store = build(makeFakes());
    await store.hydrate();
    syncWorkspaceEnvelopeMock.mockClear();

    await store.newWorkspace();

    expect(syncWorkspaceEnvelopeMock).toHaveBeenCalledTimes(1);
    const options = syncWorkspaceEnvelopeMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(options.workspaceId).toBe(store.activeId());
    expect(options.ltwPath).toBeNull();
  });

  it('caches the envelope after a trusted startup restore', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a', { ltwPath: 'C:/a.ltw' })], 'a'));
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('from-manifest.log')], sessionData: [emptySessionData()],
    }));
    const store = build(makeFakes());
    await store.hydrate();

    await store.startupRestore();

    expect(syncWorkspaceEnvelopeMock).toHaveBeenCalledTimes(1);
    expect((syncWorkspaceEnvelopeMock.mock.calls[0]![0] as Record<string, unknown>).workspaceId).toBe('a');
  });

  it('caches the envelope even at startup with no restore candidate at all', async () => {
    getAppStateMock.mockResolvedValue(appState([entry('a')], 'a'));
    const store = build(makeFakes());
    await store.hydrate();

    await store.startupRestore();

    // No .ltw to read, but the workspace is active — a bookmark added before
    // any explicit save must still have somewhere to flush into.
    expect(syncWorkspaceEnvelopeMock).toHaveBeenCalledTimes(1);
    expect((syncWorkspaceEnvelopeMock.mock.calls[0]![0] as Record<string, unknown>).workspaceId).toBe('a');
  });

  it('caches the envelope when switching into a workspace that has no .ltw yet', async () => {
    getAppStateMock.mockResolvedValue(
      appState([entry('a', { ltwPath: 'C:/a.ltw' }), entry('b')], 'a'),
    );
    const store = build(makeFakes());
    await store.hydrate();

    await store.switchWorkspace('b');

    expect(syncWorkspaceEnvelopeMock).toHaveBeenCalledTimes(1);
    const options = syncWorkspaceEnvelopeMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(options.workspaceId).toBe('b');
    expect(options.ltwPath).toBeNull();
  });

  it('is not called until the switch has fully settled, not while sessions are torn down or replayed', async () => {
    getAppStateMock.mockResolvedValue(
      appState([entry('a', { ltwPath: 'C:/a.ltw' }), entry('b', { ltwPath: 'C:/b.ltw' })], 'a'),
    );
    loadWorkspaceV4Mock.mockResolvedValue(ltw({
      sessions: [manifestSession('b1.log')], sessionData: [emptySessionData()],
    }));
    const order: string[] = [];
    beginSwitchMock.mockImplementation(() => { order.push('begin-switch'); return Promise.resolve(); });
    syncWorkspaceEnvelopeMock.mockImplementation(() => { order.push('push-envelope'); return Promise.resolve(undefined); });
    const fakes = makeFakes();
    const realClose = fakes.actions.close;
    fakes.actions.close = (id) => { order.push('close'); return realClose(id); };
    const realOpen = fakes.actions.openPath;
    fakes.actions.openPath = (p) => { order.push(`open:${p}`); return realOpen(p); };
    const store = build(fakes);
    await store.hydrate();
    await fakes.actions.openPath('a1.log');
    order.length = 0; // drop the setup-time open above

    await store.switchWorkspace('b');

    // The push lands strictly after the outgoing session is closed and the
    // incoming one replayed — never in the window the backend's own
    // switch-suppression exists to protect.
    expect(order).toEqual(['begin-switch', 'close', 'open:b1.log', 'push-envelope']);
  });
});

// ── teardown ─────────────────────────────────────────────────────────────────

describe('dispose', () => {
  it('unlistens every bridge listener', async () => {
    const store = build(makeFakes());
    await Promise.resolve();
    await Promise.resolve();
    store.dispose();
    expect(unlistened.sort()).toEqual(['agentLoad', 'auto', 'list', 'restored']);
  });

  it('cancels a pending auto-save debounce', async () => {
    vi.useFakeTimers();
    const store = build(makeFakes());
    await store.hydrate();
    store.markMutated();
    store.dispose();
    await vi.advanceTimersByTimeAsync(200);
    expect(autoSaveWorkspaceMock).not.toHaveBeenCalled();
  });
});

// ── pure helper ──────────────────────────────────────────────────────────────

describe('mirrorToStoredTabs', () => {
  it('shapes the flat mirror into the planner’s stored-tab pair', () => {
    expect(mirrorToStoredTabs({ activeWorkspaceId: 'a', tabPaths: ['x.log', 'y.log'], activeTabPath: 'y.log' }))
      .toEqual({
        storedTabs: [
          { tabId: 'solid-tab-0', paneId: 'main', isActive: false },
          { tabId: 'solid-tab-1', paneId: 'main', isActive: true },
        ],
        tabPaths: { 'solid-tab-0': 'x.log', 'solid-tab-1': 'y.log' },
      });
  });
});
