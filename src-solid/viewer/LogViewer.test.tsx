/** @jsxImportSource solid-js */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import type { HighlightSpan } from '@bridge/generated/HighlightSpan';
import type { ViewLine } from '@bridge/generated/ViewLine';
import type { DataSource } from '@viewport/DataSource';
import { FLASH_MS, LogViewer } from './LogViewer';
import { createViewerController, DEFAULT_PANE_ID } from './controller';

vi.mock('@viewport/copyText', () => ({
  buildCopyText: vi.fn(() => 'COPIED'),
  writeClipboard: vi.fn(),
}));
import { buildCopyText, writeClipboard } from '@viewport/copyText';
// The clipboard is an External pathway: the assembled text is passed through
// the backend's `anonymize_text` for the session before it is written.
vi.mock('@bridge/commands', () => ({
  anonymizeText: vi.fn((_sessionId: string, text: string) => Promise.resolve(`<${text}>`)),
}));
import { anonymizeText } from '@bridge/commands';

// ── jsdom layout stubs ─────────────────────────────────────────────────────
// jsdom has no layout: clientHeight is always 0 and scrollTop is a no-op, so
// the viewer would compute an empty window. Back both with real storage.

const ROW_H = 22; // --viewer-row-h is unset in jsdom ⇒ DEFAULT_ROW_HEIGHT
const VIEWPORT_H = 220; // exactly 10 rows
const OVERSCAN = 10;

const scrollTops = new WeakMap<Element, number>();

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.getAttribute('role') === 'grid' ? VIEWPORT_H : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return scrollTops.get(this) ?? 0;
    },
    set(this: HTMLElement, v: number) {
      scrollTops.set(this, v);
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.getAttribute('role') === 'grid' ? 1e6 : 0;
    },
  });
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

// ── Fake data source ───────────────────────────────────────────────────────

const makeLine = (n: number): ViewLine => ({
  lineNum: n,
  virtualIndex: n,
  raw: `line ${n}`,
  level: 'Info',
  tag: 'T',
  message: `line ${n}`,
  timestamp: n,
  pid: 1,
  tid: 1,
  sourceId: 'fake',
  highlights: [],
  matchedBy: [],
  isContext: false,
});

interface FakeSource extends DataSource {
  /** Fill the cache for [from, to) and notify appenders. */
  fill(from: number, to: number, total?: number): void;
  getLineSpy: ReturnType<typeof vi.fn>;
}

function makeSource(totalLines: number, cachedTo = totalLines): FakeSource {
  const cache = new Map<number, ViewLine>();
  for (let i = 0; i < cachedTo; i++) cache.set(i, makeLine(i));
  const listeners = new Set<(l: ViewLine[], t: number) => void>();
  let total = totalLines;
  const getLineSpy = vi.fn((n: number) => cache.get(n));

  const src: FakeSource = {
    get totalLines() {
      return total;
    },
    sourceId: 'fake:full',
    getLine: getLineSpy,
    // Resolve without filling — tests drive cache content explicitly via fill().
    getLines: () => Promise.resolve([]),
    onAppend(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    fill(from, to, newTotal) {
      for (let i = from; i < to; i++) cache.set(i, makeLine(i));
      if (newTotal != null) total = newTotal;
      for (const cb of listeners) cb([], total);
    },
    getLineSpy,
  };
  return src;
}

/**
 * A data source over a *line set*: `getLine(i)` indexes positionally into
 * `absLines`, exactly as `CacheDataSource` does when `getLineNumbers` is set, and
 * each `ViewLine` carries its real backend `lineNum`. `totalLines` stays the
 * unfiltered session total so tail mode has something wrong to reach for.
 */
function makeFilteredSource(absLines: number[], sessionTotal = absLines.length): FakeSource {
  const listeners = new Set<(l: ViewLine[], t: number) => void>();
  let total = sessionTotal;
  const getLineSpy = vi.fn((i: number) => {
    const abs = absLines[i];
    return abs === undefined ? undefined : makeLine(abs);
  });
  const src: FakeSource = {
    get totalLines() {
      return total;
    },
    sourceId: 'fake:filtered',
    getLine: getLineSpy,
    getLines: () => Promise.resolve([]),
    onAppend(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    fill(_from, _to, newTotal) {
      if (newTotal != null) total = newTotal;
      for (const cb of listeners) cb([], total);
    },
    getLineSpy,
  };
  return src;
}

const grid = (c: HTMLElement) => c.querySelector('[role="grid"]') as HTMLElement;
const rows = (c: HTMLElement) => [...c.querySelectorAll('[data-line]')];
const lineNums = (c: HTMLElement) => rows(c).map((r) => Number(r.getAttribute('data-line')));
const activeLine = (c: HTMLElement) => {
  const el = c.querySelector('[data-active]');
  return el ? Number(el.getAttribute('data-line')) : null;
};

const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// ── Windowing ──────────────────────────────────────────────────────────────

describe('LogViewer windowing', () => {
  it('renders the visible rows plus overscan at scrollTop 0', () => {
    const src = makeSource(1000);
    const { container } = render(() => <LogViewer dataSource={src} totalLineCount={1000} />);

    // 10 visible rows (0..9) + OVERSCAN below; nothing above line 0.
    expect(lineNums(container)).toEqual(
      Array.from({ length: VIEWPORT_H / ROW_H + OVERSCAN }, (_, i) => i),
    );
  });

  it('shifts the window when the container scrolls', () => {
    const src = makeSource(1000);
    const { container } = render(() => <LogViewer dataSource={src} totalLineCount={1000} />);

    const el = grid(container);
    el.scrollTop = 100 * ROW_H; // first visible line = 100
    fireEvent.scroll(el);

    const nums = lineNums(container);
    expect(nums[0]).toBe(100 - OVERSCAN);
    expect(nums[nums.length - 1]).toBe(109 + OVERSCAN);
    expect(nums).toHaveLength(VIEWPORT_H / ROW_H + 2 * OVERSCAN);
  });

  it('clamps the window to the last line of the file', () => {
    const src = makeSource(15);
    const { container } = render(() => <LogViewer dataSource={src} totalLineCount={15} />);
    expect(lineNums(container)).toEqual([...Array(15).keys()]);
  });

  it('renders nothing when the file is empty', () => {
    const src = makeSource(0);
    const { container } = render(() => <LogViewer dataSource={src} totalLineCount={0} />);
    expect(rows(container)).toHaveLength(0);
  });

  it('positions each row by --row-top rather than an inline pixel property', () => {
    const src = makeSource(50);
    const { container } = render(() => <LogViewer dataSource={src} totalLineCount={50} />);
    const third = rows(container)[2] as HTMLElement;
    expect(third.style.getPropertyValue('--row-top')).toBe(`${2 * ROW_H}px`);
    expect(third.style.top).toBe('');
  });

  it('renders a skeleton for a line that is not cached yet', () => {
    const src = makeSource(30, 10);
    const { container } = render(() => <LogViewer dataSource={src} totalLineCount={30} />);
    const byLine = new Map(rows(container).map((r) => [r.getAttribute('data-line'), r]));
    expect(byLine.get('5')!.hasAttribute('data-skeleton')).toBe(false);
    expect(byLine.get('15')!.hasAttribute('data-skeleton')).toBe(true);
  });
});

// ── Append repaints only the appended rows ─────────────────────────────────

describe('LogViewer append invalidation', () => {
  it('repaints only the rows whose line data resolved', async () => {
    const src = makeSource(30, 10); // 0..9 cached, 10..29 are skeletons
    const { container } = render(() => <LogViewer dataSource={src} totalLineCount={30} />);
    await flush();

    // Track every row the DOM actually touches from here on.
    const touched = new Set<number>();
    const observer = new MutationObserver((records) => {
      for (const r of records) {
        const node = r.target.nodeType === Node.TEXT_NODE ? r.target.parentElement : (r.target as Element);
        const row = node?.closest?.('[data-line]');
        if (row) touched.add(Number(row.getAttribute('data-line')));
      }
    });
    observer.observe(container, { childList: true, subtree: true, characterData: true, attributes: true });

    src.fill(10, 20); // resolve exactly the rows that were skeletons
    await flush();
    observer.disconnect();

    // Every repainted row is one whose data changed — rows 0..9 are untouched
    // even though the shared cacheVersion signal re-ran all their memos.
    expect(touched.size).toBeGreaterThan(0);
    expect([...touched].every((n) => n >= 10 && n < 20)).toBe(true);

    const byLine = new Map(rows(container).map((r) => [r.getAttribute('data-line'), r]));
    expect(byLine.get('15')!.hasAttribute('data-skeleton')).toBe(false);
    expect(byLine.get('15')!.textContent).toContain('line 15');
  });
});

// ── Tail-mode follow: one layout-free rAF write per frame ──────────────────

describe('LogViewer tail-mode auto-scroll', () => {
  let rafQueue: FrameRequestCallback[] = [];
  let realRaf: typeof globalThis.requestAnimationFrame;
  let realCancel: typeof globalThis.cancelAnimationFrame;

  beforeEach(() => {
    rafQueue = [];
    realRaf = globalThis.requestAnimationFrame;
    realCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
      rafQueue.push(cb)) as unknown as typeof globalThis.requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as unknown as typeof globalThis.cancelAnimationFrame;
  });

  afterEach(() => {
    globalThis.requestAnimationFrame = realRaf;
    globalThis.cancelAnimationFrame = realCancel;
  });

  /** Run everything queued for the next frame (callbacks may queue more). */
  const flushFrame = () => {
    const due = rafQueue;
    rafQueue = [];
    for (const cb of due) cb(0);
  };

  /** Count `scrollHeight` reads on every element until `restore()`. */
  const countScrollHeightReads = () => {
    const proto = HTMLElement.prototype;
    const original = Object.getOwnPropertyDescriptor(proto, 'scrollHeight')!;
    let reads = 0;
    Object.defineProperty(proto, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        reads += 1;
        return original.get!.call(this);
      },
    });
    return {
      reads: () => reads,
      restore: () => Object.defineProperty(proto, 'scrollHeight', original),
    };
  };

  const mountTailing = () => {
    const src = makeSource(100);
    const { container } = render(() => (
      <LogViewer dataSource={src} totalLineCount={100} tailMode />
    ));
    flushFrame(); // the mount-time follow
    return { src, container, el: grid(container) };
  };

  it('follows the tail without reading scrollHeight back off the element', () => {
    const { src, container, el } = mountTailing();
    const spy = countScrollHeightReads();
    try {
      src.fill(100, 200, 200);
      expect(rafQueue).toHaveLength(1);
      flushFrame();

      // The target comes from the spacer geometry the component already owns,
      // so the frame that commits the append performs no layout read.
      expect(spy.reads()).toBe(0);
      // jsdom does not clamp; the browser does. The write is deliberately the
      // full content height so no `scrollHeight` read is needed to stay pinned.
      expect(el.scrollTop).toBe(200 * ROW_H);
    } finally {
      spy.restore();
    }

    // The window moved to the tail inside the same frame — no scroll event
    // round-trip was needed to update the rendered rows.
    expect(lineNums(container)).toContain(199);
    expect(lineNums(container)).not.toContain(0);
  });

  it('coalesces several appends in one frame into a single scroll write', () => {
    const { src, el } = mountTailing();
    src.fill(100, 200, 200);
    src.fill(200, 300, 300);
    src.fill(300, 400, 400);

    // Three appends, one queued frame — and it targets the latest total.
    expect(rafQueue).toHaveLength(1);
    flushFrame();
    expect(el.scrollTop).toBe(400 * ROW_H);
    expect(rafQueue).toHaveLength(0);
  });

  it('schedules no follow frame once the user has scrolled away', () => {
    const { src, el } = mountTailing();
    fireEvent.wheel(el, { deltaY: -100 }); // disables auto-scroll
    src.fill(100, 200, 200);
    expect(rafQueue).toHaveLength(0);
  });
});

// ── Keyboard ───────────────────────────────────────────────────────────────

describe('LogViewer keyboard navigation', () => {
  let src: FakeSource;
  let container: HTMLElement;

  beforeEach(() => {
    src = makeSource(1000);
    container = render(() => <LogViewer dataSource={src} totalLineCount={1000} />).container;
  });

  const key = (k: string, init: KeyboardEventInit = {}) =>
    fireEvent.keyDown(grid(container), { key: k, ...init });

  it('ArrowDown lands on the first visible line, then advances one line at a time', () => {
    key('ArrowDown');
    expect(activeLine(container)).toBe(0);
    key('ArrowDown');
    expect(activeLine(container)).toBe(1);
    key('ArrowDown');
    expect(activeLine(container)).toBe(2);
  });

  it('ArrowUp moves back one line and stops at the start of the file', () => {
    key('ArrowDown');
    key('ArrowDown');
    expect(activeLine(container)).toBe(1);
    key('ArrowUp');
    expect(activeLine(container)).toBe(0);
    key('ArrowUp');
    expect(activeLine(container)).toBe(0);
  });

  it('PageDown/PageUp move by visibleRows − 1', () => {
    key('ArrowDown'); // cursor → 0
    key('PageDown');
    expect(activeLine(container)).toBe(VIEWPORT_H / ROW_H - 1); // 9
    key('PageDown');
    expect(activeLine(container)).toBe(2 * (VIEWPORT_H / ROW_H - 1)); // 18
    key('PageUp');
    expect(activeLine(container)).toBe(VIEWPORT_H / ROW_H - 1);
  });

  it('End jumps to the last line and scrolls it into view; Home returns to the top', () => {
    key('End');
    expect(activeLine(container)).toBe(999);
    expect(grid(container).scrollTop).toBe(1000 * ROW_H - VIEWPORT_H);
    expect(lineNums(container)).toContain(999);
    expect(lineNums(container)).not.toContain(0);

    key('Home');
    expect(activeLine(container)).toBe(0);
    expect(grid(container).scrollTop).toBe(0);
    expect(lineNums(container)).toContain(0);
  });

  it('scrolls the cursor into view when it walks past the bottom of the viewport', () => {
    key('ArrowDown'); // 0
    for (let i = 0; i < 12; i++) key('ArrowDown'); // → 12, past the 10 visible rows
    expect(activeLine(container)).toBe(12);
    expect(grid(container).scrollTop).toBe(13 * ROW_H - VIEWPORT_H);
  });
});

// ── Copy ───────────────────────────────────────────────────────────────────

describe('LogViewer copy', () => {
  it('Ctrl+C builds the copy text from the current selection and writes it', async () => {
    const src = makeSource(100);
    const { container } = render(() => <LogViewer dataSource={src} totalLineCount={100} />);

    const row3 = rows(container).find((r) => r.getAttribute('data-line') === '3')!;
    fireEvent.click(row3);
    expect(container.querySelector('[data-selected]')?.getAttribute('data-line')).toBe('3');

    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });

    expect(buildCopyText).toHaveBeenCalledTimes(1);
    const [selection, getText] = vi.mocked(buildCopyText).mock.calls[0];
    expect(selection.mode).toBe('line');
    expect([...selection.selected]).toEqual([3]);
    expect(getText(3)).toBe('line 3');
    // A bare viewer (no session) has nothing to redact against; the write is
    // still a promise continuation, hence the wait.
    await vi.waitFor(() => expect(writeClipboard).toHaveBeenCalledWith('COPIED'));
    expect(anonymizeText).not.toHaveBeenCalled();
  });

  it('with a session, awaits anonymizeText for that session and writes ITS result', async () => {
    const src = makeSource(100);
    const { container } = render(() => <LogViewer dataSource={src} totalLineCount={100} sessionId="s1" />);
    fireEvent.click(rows(container).find((r) => r.getAttribute('data-line') === '3')!);
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });

    expect(anonymizeText).toHaveBeenCalledWith('s1', 'COPIED');
    // Nothing is written until the redaction resolves.
    expect(writeClipboard).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(writeClipboard).toHaveBeenCalledWith('<COPIED>'));
    expect(writeClipboard).toHaveBeenCalledTimes(1);
  });

  it('a rejected anonymizeText writes nothing and reports through onError', async () => {
    vi.mocked(anonymizeText).mockRejectedValueOnce(new Error('Forbidden'));
    const onError = vi.fn();
    const src = makeSource(100);
    const { container } = render(() => (
      <LogViewer dataSource={src} totalLineCount={100} sessionId="s1" onError={onError} />
    ));
    fireEvent.click(rows(container).find((r) => r.getAttribute('data-line') === '3')!);
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });

    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith('Copy failed: Error: Forbidden'));
    expect(writeClipboard).not.toHaveBeenCalled();
  });

  /** Select rows 0..to with a click and a shift-click, then press Ctrl+C. */
  const copyThrough = (container: HTMLElement, to: number) => {
    const row = (n: number) => rows(container).find((r) => r.getAttribute('data-line') === String(n))!;
    fireEvent.click(row(0));
    fireEvent.click(row(to), { shiftKey: true });
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });
  };

  it('loads selected lines the cache does not hold before copying', async () => {
    const src = makeSource(100, 4);
    render(() => <LogViewer dataSource={src} totalLineCount={100} />);
    const getLines = vi.fn((offset: number, count: number) =>
      Promise.resolve(Array.from({ length: count }, (_, i) => makeLine(offset + i))));
    src.getLines = getLines;
    copyThrough(document.body, 8);

    await vi.waitFor(() => expect(writeClipboard).toHaveBeenCalledTimes(1));
    expect(getLines).toHaveBeenCalledWith(4, 5);
    const [, getText] = vi.mocked(buildCopyText).mock.calls[0];
    expect([0, 3, 4, 8].map(getText)).toEqual(['line 0', 'line 3', 'line 4', 'line 8']);
  });

  it('copies nothing and says so when a selected line cannot be loaded', async () => {
    const onError = vi.fn();
    const src = makeSource(100, 4); // getLines resolves with no lines
    render(() => <LogViewer dataSource={src} totalLineCount={100} onError={onError} />);
    copyThrough(document.body, 8);

    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringContaining('could not be loaded')));
    expect(writeClipboard).not.toHaveBeenCalled();
  });

  it('does not copy when nothing is selected', () => {
    const src = makeSource(100);
    render(() => <LogViewer dataSource={src} totalLineCount={100} />);
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });
    expect(buildCopyText).not.toHaveBeenCalled();
    expect(writeClipboard).not.toHaveBeenCalled();
    expect(anonymizeText).not.toHaveBeenCalled();
  });

  it('shift+click extends the selection from the anchor', () => {
    const src = makeSource(100);
    const { container } = render(() => <LogViewer dataSource={src} totalLineCount={100} />);
    const at = (n: number) => rows(container).find((r) => r.getAttribute('data-line') === String(n))!;

    fireEvent.click(at(2));
    fireEvent.click(at(5), { shiftKey: true });
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });

    const [selection] = vi.mocked(buildCopyText).mock.calls[0];
    expect([...selection.selected].sort((a, b) => a - b)).toEqual([2, 3, 4, 5]);
  });
});

// ── Viewer controller (W0a) ────────────────────────────────────────────────

describe('LogViewer + ViewerController', () => {
  const SID = 'session-a';

  it('attaches a pane on mount and detaches it on unmount', () => {
    const controller = createViewerController({ focusSession: vi.fn() });
    const src = makeSource(100);
    const { unmount, container } = render(() => (
      <LogViewer dataSource={src} totalLineCount={100} sessionId={SID} controller={controller} />
    ));

    // A controller jump reaches the mounted pane.
    controller.scrollToLine(SID, 60);
    expect(grid(container).scrollTop).toBeGreaterThan(0);

    unmount();
    // After unmount the handle is gone — the jump only records the cursor.
    expect(() => controller.scrollToLine(SID, 10)).not.toThrow();
    expect(controller.cursor()).toMatchObject({ sessionId: SID, line: 10 });
    controller.dispose();
  });

  it('binds its session to its pane, and rebinds when the session changes', () => {
    const controller = createViewerController({ focusSession: vi.fn() });
    const src = makeSource(100);
    const [sid, setSid] = createSignal(SID);
    render(() => (
      <LogViewer
        dataSource={src}
        totalLineCount={100}
        sessionId={sid()}
        paneId="side"
        controller={controller}
      />
    ));

    expect(controller.paneForSession(SID)).toBe('side');

    setSid('session-b');
    expect(controller.paneForSession('session-b')).toBe('side');
    // The old session no longer claims the pane.
    expect(controller.paneForSession(SID)).toBe(DEFAULT_PANE_ID);
    controller.dispose();
  });

  it('routes a controller jump with a selection through the pane handle', () => {
    const controller = createViewerController({ focusSession: vi.fn() });
    const src = makeSource(100);
    render(() => (
      <LogViewer dataSource={src} totalLineCount={100} sessionId={SID} controller={controller} />
    ));

    controller.scrollToLine(SID, 4, { select: [4, 6] });
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });

    const [selection] = vi.mocked(buildCopyText).mock.calls[0];
    expect([...selection.selected].sort((a, b) => a - b)).toEqual([4, 5, 6]);
    controller.dispose();
  });

  it('reports its own cursor to the controller and onCursorChange', () => {
    const controller = createViewerController({ focusSession: vi.fn() });
    const onCursorChange = vi.fn();
    const src = makeSource(100);
    const { container } = render(() => (
      <LogViewer
        dataSource={src}
        totalLineCount={100}
        sessionId={SID}
        controller={controller}
        onCursorChange={onCursorChange}
      />
    ));

    const at = (n: number) =>
      rows(container).find((r) => r.getAttribute('data-line') === String(n))!;
    fireEvent.click(at(7));

    expect(controller.cursor()).toEqual({ sessionId: SID, line: 7 });
    expect(onCursorChange).toHaveBeenCalledWith(7);
    controller.dispose();
  });

  it('parks the cursor on a controller jump target and does not echo it back unattributed', () => {
    const controller = createViewerController({ focusSession: vi.fn() });
    const onCursorChange = vi.fn();
    const seen: unknown[] = [];
    controller.onCursorChange((c) => seen.push(c));
    const src = makeSource(100);
    const { container } = render(() => (
      <LogViewer
        dataSource={src}
        totalLineCount={100}
        sessionId={SID}
        controller={controller}
        onCursorChange={onCursorChange}
      />
    ));

    controller.scrollToLine(SID, 12, { source: 'user' });

    expect(activeLine(container)).toBe(12);
    // One cursor change, and it is the attributed one the controller published.
    expect(seen).toEqual([{ sessionId: SID, line: 12, source: 'user' }]);
    expect(controller.cursor()).toEqual({ sessionId: SID, line: 12, source: 'user' });
    expect(onCursorChange).toHaveBeenCalledTimes(1);
    expect(onCursorChange).toHaveBeenCalledWith(12);

    // A plain jump (no highlight) moves the cursor but selects nothing.
    expect(container.querySelector('[data-selected]')).toBeNull();
    expect(container.querySelector('[data-flash]')).toBeNull();
    controller.dispose();
  });

  it('a highlight jump selects the landing row and flashes it until FLASH_MS', () => {
    vi.useFakeTimers();
    try {
      const controller = createViewerController({ focusSession: vi.fn() });
      const src = makeSource(100);
      const { container } = render(() => (
        <LogViewer dataSource={src} totalLineCount={100} sessionId={SID} controller={controller} />
      ));
      const at = (n: number) =>
        rows(container).find((r) => r.getAttribute('data-line') === String(n))!;

      controller.scrollToLine(SID, 12, { highlight: true, source: 'analysis' });

      expect(at(12).hasAttribute('data-selected')).toBe(true);
      expect(at(12).hasAttribute('data-active')).toBe(true);
      expect(at(12).getAttribute('data-flash')).toBe('a');
      expect(container.querySelectorAll('[data-flash]')).toHaveLength(1);

      // Flashing the same row again alternates the phase so the animation restarts.
      controller.scrollToLine(SID, 12, { highlight: true, source: 'user' });
      expect(at(12).getAttribute('data-flash')).toBe('b');

      // The flash is one-shot; the selection and cursor stay.
      vi.advanceTimersByTime(FLASH_MS);
      expect(container.querySelector('[data-flash]')).toBeNull();
      expect(at(12).hasAttribute('data-selected')).toBe(true);
      expect(at(12).hasAttribute('data-active')).toBe(true);

      // A later jump elsewhere moves the flash — the old row does not keep it.
      controller.scrollToLine(SID, 3, { highlight: true, source: 'user' });
      expect(at(3).getAttribute('data-flash')).toBe('a');
      expect(at(12).hasAttribute('data-flash')).toBe(false);
      expect(at(12).hasAttribute('data-selected')).toBe(false);
      controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('activates its pane on pointer-down (S1: split-pane focus)', () => {
    const controller = createViewerController({ focusSession: vi.fn() });
    const focusPane = vi.spyOn(controller, 'focusPane');
    const onActivate = vi.fn();
    const src = makeSource(100);
    const { container } = render(() => (
      <LogViewer
        dataSource={src}
        totalLineCount={100}
        sessionId={SID}
        paneId="mine"
        controller={controller}
        onActivate={onActivate}
      />
    ));
    focusPane.mockClear(); // drop the mount-time attachPane call

    fireEvent.pointerDown(grid(container));

    expect(focusPane).toHaveBeenCalledWith('mine');
    expect(onActivate).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it('activates its pane on native focus without a pointer-down', () => {
    const controller = createViewerController({ focusSession: vi.fn() });
    const focusPane = vi.spyOn(controller, 'focusPane');
    const onActivate = vi.fn();
    const src = makeSource(100);
    const { container } = render(() => (
      <LogViewer
        dataSource={src}
        totalLineCount={100}
        sessionId={SID}
        paneId="mine"
        controller={controller}
        onActivate={onActivate}
      />
    ));
    focusPane.mockClear();

    fireEvent.focusIn(grid(container));

    expect(focusPane).toHaveBeenCalledWith('mine');
    expect(onActivate).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it('renders controller highlights over the line spans', () => {
    const controller = createViewerController({ focusSession: vi.fn() });
    controller.setHighlights(
      SID,
      new Map([[2, [{ start: 0, end: 4, kind: { type: 'Search' } } as HighlightSpan]]]),
    );
    const src = makeSource(20);
    const { container } = render(() => (
      <LogViewer dataSource={src} totalLineCount={20} sessionId={SID} controller={controller} />
    ));

    const at = (n: number) =>
      rows(container).find((r) => r.getAttribute('data-line') === String(n))!;
    expect(at(2).querySelector('mark')?.textContent).toBe('line');
    expect(at(3).querySelector('mark')).toBeNull();
    controller.dispose();
  });
});

// ── Absolute line numbers vs rendered indices (H1–H4) ──────────────────────

describe('LogViewer with a line set active', () => {
  const SID = 'filtered-session';

  /** 400 matches, sparse and far into a large file: rendered i ⇒ 61234 + i*7. */
  const ABS = Array.from({ length: 400 }, (_, i) => 61_234 + i * 7);
  const SESSION_TOTAL = 300_000;

  const mountFiltered = (opts: { tailMode?: boolean } = {}) => {
    const controller = createViewerController({ focusSession: vi.fn() });
    controller.setLineSet(SID, 'filter', new Set(ABS));
    const src = makeFilteredSource(ABS, SESSION_TOTAL);
    const onCursorChange = vi.fn();
    const rendered = render(() => (
      <LogViewer
        dataSource={src}
        totalLineCount={ABS.length}
        sessionId={SID}
        controller={controller}
        onCursorChange={onCursorChange}
        tailMode={opts.tailMode}
      />
    ));
    return { controller, src, onCursorChange, ...rendered };
  };

  const at = (c: HTMLElement, rendered: number) =>
    rows(c).find((r) => r.getAttribute('data-line') === String(rendered))!;
  const gutter = (row: Element) => row.firstElementChild!.textContent!.trim();

  it('prints the absolute backend line number in the gutter, not the row index', () => {
    const { container, controller } = mountFiltered();

    expect(gutter(at(container, 0))).toBe(String(ABS[0] + 1));
    expect(gutter(at(container, 1))).toBe(String(ABS[1] + 1));
    expect(gutter(at(container, 5))).toBe(String(ABS[5] + 1));
    controller.dispose();
  });

  it('falls back to the positional number for a row that has not resolved', () => {
    const controller = createViewerController({ focusSession: vi.fn() });
    controller.setLineSet(SID, 'filter', new Set(ABS));
    // Nothing is cached: every row is a skeleton.
    const src = makeFilteredSource([], SESSION_TOTAL);
    const { container } = render(() => (
      <LogViewer
        dataSource={src}
        totalLineCount={ABS.length}
        sessionId={SID}
        controller={controller}
      />
    ));

    const row = at(container, 3);
    expect(row.hasAttribute('data-skeleton')).toBe(true);
    expect(gutter(row)).toBe('4');
    controller.dispose();
  });

  it('publishes the clicked row as an absolute line number', () => {
    const { container, controller, onCursorChange } = mountFiltered();

    fireEvent.click(at(container, 2));

    expect(controller.cursor()).toEqual({ sessionId: SID, line: ABS[2] });
    expect(onCursorChange).toHaveBeenCalledWith(ABS[2]);
    controller.dispose();
  });

  it('maps an absolute scrollToLine onto the row that holds it', () => {
    const { container, controller } = mountFiltered();
    const el = grid(container);

    controller.scrollToLine(SID, ABS[300]);

    // Rendered row 300 scrolled just inside the bottom edge — not
    // `ABS[300] * ROW_H`, which the browser would clamp away entirely.
    expect(el.scrollTop).toBe(300 * ROW_H + ROW_H - VIEWPORT_H);
    fireEvent.scroll(el);
    expect(lineNums(container)).toContain(300);
    expect(gutter(at(container, 300))).toBe(String(ABS[300] + 1));
    controller.dispose();
  });

  it('snaps an absolute line that is not itself matched to the nearest row', () => {
    const { container, controller } = mountFiltered();
    const el = grid(container);

    // ABS[100] + 3 is between two matches — the nearest row at or after it is 101.
    controller.scrollToLine(SID, ABS[100] + 3);

    expect(el.scrollTop).toBe(101 * ROW_H + ROW_H - VIEWPORT_H);
    controller.dispose();
  });

  it('flashes and selects the rendered row that holds an absolute highlight target', () => {
    const { container, controller, onCursorChange } = mountFiltered();

    controller.scrollToLine(SID, ABS[5], { highlight: true, source: 'user' });

    // Row 5, not row ABS[5]: the marker lands on the row the bookmark's line renders as.
    expect(at(container, 5).getAttribute('data-flash')).toBe('a');
    expect(at(container, 5).hasAttribute('data-selected')).toBe(true);
    expect(at(container, 5).hasAttribute('data-active')).toBe(true);
    expect(container.querySelectorAll('[data-flash]')).toHaveLength(1);
    // The cursor the pane reports out is still the absolute line.
    expect(onCursorChange).toHaveBeenCalledWith(ABS[5]);
    expect(controller.cursor()).toMatchObject({ sessionId: SID, line: ABS[5], source: 'user' });
    controller.dispose();
  });

  it('maps an absolute selection range onto rendered rows', () => {
    const { container, controller } = mountFiltered();

    controller.scrollToLine(SID, ABS[4], { select: [ABS[4], ABS[6]] });
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });

    const [selection] = vi.mocked(buildCopyText).mock.calls[0];
    expect([...selection.selected].sort((a, b) => a - b)).toEqual([4, 5, 6]);
    void container;
    controller.dispose();
  });

  it('sizes tail mode to the line set, not the unfiltered stream total', () => {
    const { container, controller } = mountFiltered({ tailMode: true });
    const el = grid(container);

    expect(el.getAttribute('aria-rowcount')).toBe(String(ABS.length));
    expect((el.firstElementChild as HTMLElement).style.getPropertyValue('--spacer-h'))
      .toBe(`${ABS.length * ROW_H}px`);
    controller.dispose();
  });

  it('keeps tail mode on the stream total when no line set is active', () => {
    const src = makeSource(100);
    const { container } = render(() => (
      <LogViewer dataSource={src} totalLineCount={100} tailMode />
    ));
    const el = grid(container);
    expect(el.getAttribute('aria-rowcount')).toBe('100');
  });
});

// ── Accessibility: the grid pattern is complete (L1) ───────────────────────

describe('LogViewer grid semantics', () => {
  it('gives every row a row role, a 1-based aria-rowindex and gridcells', () => {
    const src = makeSource(50);
    const { container } = render(() => <LogViewer dataSource={src} totalLineCount={50} />);

    const third = rows(container)[2];
    expect(third.getAttribute('role')).toBe('row');
    expect(third.getAttribute('aria-rowindex')).toBe('3');
    expect(third.querySelectorAll('[role="gridcell"]').length).toBeGreaterThan(0);
  });
});
