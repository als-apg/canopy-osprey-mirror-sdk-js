import { describe, expect, it } from 'vitest';
import { validate } from './validate.js';
import { SCHEMA_VERSION } from './index.js';
import type { ScreenJSON } from './index.js';

// Typed as ScreenJSON so tsc proves the hand-written types carry every host-behaviour field (host and
// derived macros, initial values, local channels, colour mode);
// validate() proves the copied schema accepts the same document.
const screen: ScreenJSON = {
  schemaVersion: SCHEMA_VERSION,
  kind: 'screen',
  id: 's',
  metadata: {
    title: 'S',
    source: { type: 'caqtdm-converter', sourceFile: 'dir/main.ui' },
    size: { width: 100, height: 100 },
    colorMode: 'light',
  },
  macros: [
    { name: 'FILE', default: 'main.ui', hostValue: 'file' },
    { name: 'NAME', default: '' },
    {
      name: 'SHORT',
      default: 'x',
      derivedFrom: { macro: 'NAME', pattern: '^(\\w+):.*', replacement: '\\1' },
    },
  ],
  formulas: [{ name: 'f-001', expression: 'A+1', bindings: { A: 'loc://a' }, initialValue: 5 }],
  localChannels: ['loc://a?type=int&init=3'],
  root: {
    id: 'w-001',
    type: 'absolute-canvas',
    props: {
      width: 100,
      height: 100,
    },
    geometry: { x: 0, y: 0, width: 100, height: 100 },
  },
};

describe('host behaviour fields', () => {
  it('validate accepts a typed screen carrying them all', () => {
    expect(validate(screen)).toEqual([]);
  });

  it('validate accepts a typed self-reading formula with a period', () => {
    const counter = { name: 'f-002', expression: '{prev} + 1', initialValue: 0, periodMs: 400 };
    expect(validate({ ...screen, formulas: [...(screen.formulas ?? []), counter] })).toEqual([]);
  });

  it('the schema refuses a binding named prev and a period below 100 ms', () => {
    const named = { name: 'f-002', expression: 'prev + 1', bindings: { prev: 'loc://a' } };
    const fast = { name: 'f-002', expression: '{prev} + 1', periodMs: 50 };
    expect(validate({ ...screen, formulas: [named] })).not.toEqual([]);
    expect(validate({ ...screen, formulas: [fast] })).not.toEqual([]);
  });

  it('the schema refuses a colorMode the type does not allow', () => {
    expect(
      validate({ ...screen, metadata: { ...screen.metadata, colorMode: 'dark' } })
    ).not.toEqual([]);
  });
});
