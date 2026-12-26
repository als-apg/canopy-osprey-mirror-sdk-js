import { useEffect, useState } from 'react';

// What one document knows of each family: whether a load of it has settled, and
// who waits for that. A family is asked for once; it is asked for again only
// while no load of it has settled, each time the document's font set finishes a
// round of loading. Firefox drops a `fonts.load()` that is in flight when it
// rebuilds the document's font faces, and that promise never settles: a pending
// load is never what a later mount waits on.
interface Family {
  settled: boolean;
  waiters: Set<() => void>;
}

interface DocFonts {
  families: Map<string, Family>;
  listening: boolean;
}

const docs = new WeakMap<Document, DocFonts>();

function ask(doc: Document, name: string, family: Family): void {
  const settle = () => {
    if (family.settled) return;
    family.settled = true;
    for (const wake of family.waiters) wake();
    family.waiters.clear();
  };
  // A rejected load still settles: the caller draws with the fallback face
  // instead of waiting forever.
  doc.fonts.load('1em ' + name).then(settle, settle);
}

function fontsOf(doc: Document): DocFonts {
  let state = docs.get(doc);
  if (!state) {
    state = { families: new Map(), listening: false };
    docs.set(doc, state);
  }
  return state;
}

/**
 * Calls `wake` once a load of `name` has settled in `doc`, and returns the call
 * that stops waiting. Documents without the Font Loading API (jsdom, old embeds)
 * have nothing to wait for.
 */
function whenLoaded(name: string, doc: Document, wake: () => void): () => void {
  if (!doc.fonts || typeof doc.fonts.load !== 'function') {
    void Promise.resolve().then(wake);
    return () => undefined;
  }
  const state = fontsOf(doc);
  let family = state.families.get(name);
  if (family?.settled) {
    void Promise.resolve().then(wake);
    return () => undefined;
  }
  const waiter = () => wake();
  if (!family) {
    family = { settled: false, waiters: new Set([waiter]) };
    state.families.set(name, family);
    ask(doc, name, family);
  } else {
    family.waiters.add(waiter);
  }
  const fonts = doc.fonts;
  if (!state.listening && typeof fonts.addEventListener === 'function') {
    state.listening = true;
    const again = () => {
      for (const [n, f] of state.families) if (!f.settled) ask(doc, n, f);
    };
    fonts.addEventListener('loadingdone', again);
    fonts.addEventListener('loadingerror', again);
  }
  const held = family;
  return () => {
    held.waiters.delete(waiter);
  };
}

/**
 * True once `family` has finished loading in `doc`, whether the load succeeded
 * or failed. False while `family` is undefined or empty.
 *
 * `doc` defaults to the global document. Without one (server rendering) the
 * hook loads nothing and stays false.
 *
 * Canvas text (charts) is measured with whatever face is available at draw
 * time, so a consumer redraws when this flips to true.
 */
export function useFontsReady(family: string | undefined, doc?: Document): boolean {
  const target = doc ?? (typeof document === 'undefined' ? undefined : document);
  const [settled, setSettled] = useState<{ family: string; doc: Document } | null>(null);

  useEffect(() => {
    if (!family || !target) return;
    return whenLoaded(family, target, () => setSettled({ family, doc: target }));
  }, [family, target]);

  return !!family && settled !== null && settled.family === family && settled.doc === target;
}
