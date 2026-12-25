import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useFontsReady } from './useFontsReady.js';

type Load = (font: string) => Promise<unknown>;

// jsdom has no FontFaceSet, and the cache is keyed by document: every test
// gets its own document with its own `fonts.load` stub.
function docWithFonts(load: Load): Document {
  const doc = document.implementation.createHTMLDocument('fonts');
  Object.defineProperty(doc, 'fonts', { value: { load }, configurable: true });
  return doc;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

// A document whose font set is an event target, as a browser's is. Firefox drops
// a `fonts.load()` that is in flight when it rebuilds the document's font faces:
// that promise never settles, and the set goes on to finish its round of loading
// (`loadingdone`). A load that never settles is what `pending` returns here.
function docWithFontSet(load: Load): { doc: Document; set: EventTarget } {
  const doc = document.implementation.createHTMLDocument('font set');
  const set = Object.assign(new EventTarget(), { load });
  Object.defineProperty(doc, 'fonts', { value: set, configurable: true });
  return { doc, set };
}

const pending = (): Promise<never> => new Promise<never>(() => undefined);

describe('useFontsReady after a dropped load', () => {
  it('asks again when the set finishes loading, and turns true once that load settles', async () => {
    const load = vi.fn<Load>(pending);
    const { doc, set } = docWithFontSet(load);
    const { result } = renderHook(() => useFontsReady('IBM Plex Sans', doc));
    await flush();
    expect(result.current).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);

    load.mockImplementation(() => Promise.resolve([]));
    set.dispatchEvent(new Event('loadingdone'));
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenLastCalledWith('1em IBM Plex Sans');
    expect(result.current).toBe(true);
  });

  it('asks again when the set reports a loading error', async () => {
    const load = vi.fn<Load>(pending);
    const { doc, set } = docWithFontSet(load);
    const { result } = renderHook(() => useFontsReady('IBM Plex Sans', doc));
    await flush();

    load.mockImplementation(() => Promise.reject(new Error('network')));
    set.dispatchEvent(new Event('loadingerror'));
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    expect(result.current).toBe(true);
  });

  it('keeps asking until a load settles, and a later mount does not wait on a dropped one', async () => {
    const load = vi.fn<Load>(pending);
    const { doc, set } = docWithFontSet(load);
    const first = renderHook(() => useFontsReady('IBM Plex Sans', doc));
    await flush();

    set.dispatchEvent(new Event('loadingdone'));
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    expect(first.result.current).toBe(false);

    load.mockImplementation(() => Promise.resolve([]));
    set.dispatchEvent(new Event('loadingdone'));
    await flush();
    expect(load).toHaveBeenCalledTimes(3);
    expect(first.result.current).toBe(true);

    const late = renderHook(() => useFontsReady('IBM Plex Sans', doc));
    await flush();
    expect(late.result.current).toBe(true);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('asks nothing more once the family has settled', async () => {
    const load = vi.fn<Load>(() => Promise.resolve([]));
    const { doc, set } = docWithFontSet(load);
    const { result } = renderHook(() => useFontsReady('IBM Plex Sans', doc));
    await flush();
    expect(result.current).toBe(true);

    set.dispatchEvent(new Event('loadingdone'));
    set.dispatchEvent(new Event('loadingerror'));
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe('useFontsReady', () => {
  it('is false while the family is undefined and requests nothing', async () => {
    const load = vi.fn<Load>(() => Promise.resolve([]));
    const doc = docWithFonts(load);
    const { result } = renderHook(() => useFontsReady(undefined, doc));
    await flush();
    expect(result.current).toBe(false);
    expect(load).not.toHaveBeenCalled();
  });

  it('is false for an empty family', async () => {
    const load = vi.fn<Load>(() => Promise.resolve([]));
    const doc = docWithFonts(load);
    const { result } = renderHook(() => useFontsReady('', doc));
    await flush();
    expect(result.current).toBe(false);
    expect(load).not.toHaveBeenCalled();
  });

  it('turns true once the load resolves, and not before', async () => {
    let resolve!: (faces: unknown[]) => void;
    const load = vi.fn<Load>(() => new Promise((r) => (resolve = r)));
    const doc = docWithFonts(load);
    const { result } = renderHook(() => useFontsReady('IBM Plex Sans', doc));
    await flush();
    expect(result.current).toBe(false);
    expect(load).toHaveBeenCalledWith('1em IBM Plex Sans');

    resolve([]);
    await flush();
    expect(result.current).toBe(true);
  });

  it('turns true when the load rejects', async () => {
    let reject!: (reason: Error) => void;
    const load = vi.fn<Load>(() => new Promise((_, r) => (reject = r)));
    const doc = docWithFonts(load);
    const { result } = renderHook(() => useFontsReady('Missing Face', doc));
    await flush();
    expect(result.current).toBe(false);

    reject(new Error('network'));
    await flush();
    expect(result.current).toBe(true);
  });

  it('is ready at once in a document without the Font Loading API', async () => {
    const doc = document.implementation.createHTMLDocument('no fonts');
    const { result } = renderHook(() => useFontsReady('IBM Plex Sans', doc));
    await flush();
    expect(result.current).toBe(true);
  });

  it('shares one load between two mounts of one family in one document', async () => {
    const load = vi.fn<Load>(() => Promise.resolve([]));
    const doc = docWithFonts(load);
    const first = renderHook(() => useFontsReady('IBM Plex Mono', doc));
    const second = renderHook(() => useFontsReady('IBM Plex Mono', doc));
    await flush();
    expect(first.result.current).toBe(true);
    expect(second.result.current).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    // A mount after the load settled reuses the stored promise too.
    const late = renderHook(() => useFontsReady('IBM Plex Mono', doc));
    await flush();
    expect(late.result.current).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('loads each family once: two families make two calls', async () => {
    const load = vi.fn<Load>(() => Promise.resolve([]));
    const doc = docWithFonts(load);
    const sans = renderHook(() => useFontsReady('IBM Plex Sans', doc));
    const mono = renderHook(() => useFontsReady('IBM Plex Mono', doc));
    await flush();
    expect(sans.result.current).toBe(true);
    expect(mono.result.current).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledWith('1em IBM Plex Sans');
    expect(load).toHaveBeenCalledWith('1em IBM Plex Mono');
  });

  it('keeps one cache per document', async () => {
    const loadA = vi.fn<Load>(() => Promise.resolve([]));
    const loadB = vi.fn<Load>(() => Promise.resolve([]));
    const docA = docWithFonts(loadA);
    const docB = docWithFonts(loadB);
    renderHook(() => useFontsReady('IBM Plex Sans', docA));
    renderHook(() => useFontsReady('IBM Plex Sans', docB));
    await flush();
    expect(loadA).toHaveBeenCalledTimes(1);
    expect(loadB).toHaveBeenCalledTimes(1);
  });

  it('defaults to the global document when none is given', async () => {
    const load = vi.fn<Load>(() => Promise.resolve([]));
    Object.defineProperty(document, 'fonts', { value: { load }, configurable: true });
    try {
      const { result } = renderHook(() => useFontsReady('IBM Plex Serif'));
      await flush();
      expect(result.current).toBe(true);
      expect(load).toHaveBeenCalledWith('1em IBM Plex Serif');
    } finally {
      Reflect.deleteProperty(document, 'fonts');
    }
  });

  it('drops back to false when the family changes, until the new one settles', async () => {
    let resolveMono!: (faces: unknown[]) => void;
    const load = vi.fn<Load>((font) =>
      font.endsWith('Mono') ? new Promise((r) => (resolveMono = r)) : Promise.resolve([])
    );
    const doc = docWithFonts(load);
    const { result, rerender } = renderHook(({ family }) => useFontsReady(family, doc), {
      initialProps: { family: 'IBM Plex Sans' },
    });
    await flush();
    expect(result.current).toBe(true);

    rerender({ family: 'IBM Plex Mono' });
    await flush();
    expect(result.current).toBe(false);

    resolveMono([]);
    await flush();
    expect(result.current).toBe(true);
  });
});
