import { describe, expect, it } from 'vitest';
import { isAction, readActions } from './index.js';
import type { Action } from './index.js';

const variants: Action[] = [
  { type: 'open_display', file: 'other.screen.json', target: 'replace' },
  { type: 'open_display', file: 'other.screen.json', macros: { P: 'X' }, target: 'tab' },
  { type: 'open_display', file: 'other.screen.json', target: 'window' },
  { type: 'write_pv', pvName: 'loc://x', value: 1 },
  { type: 'write_pv', pvName: 'SYS:PV', value: 'on' },
  { type: 'execute', command: 'ls -l' },
  { type: 'execute', command: 'ls -l', description: 'List' },
  { type: 'open_webpage', url: 'https://example.org' },
  { type: 'open_file', file: 'notes.txt' },
  { type: 'close_display' },
  { type: 'run_script' },
  { type: 'run_script', file: 'scripts/reset.py', description: 'Reset' },
  { type: 'reload_display' },
  { type: 'print_display' },
  { type: 'maximize_display' },
  { type: 'maximize_display', fullScreen: true },
  { type: 'maximize_display', fullScreen: false },
];

describe('isAction', () => {
  it.each(variants.map((v) => [v.type, v] as const))('accepts %s', (_t, v) => {
    expect(isAction(v)).toBe(true);
  });

  it('rejects an unknown type', () => {
    expect(isAction({ type: 'launch_rocket', target: 'moon' })).toBe(false);
  });

  it.each([
    ['null', null],
    ['string', 'open_display'],
    ['array', []],
    ['no type', { file: 'a' }],
    ['open_display without file', { type: 'open_display', target: 'tab' }],
    ['open_display bad target', { type: 'open_display', file: 'a', target: 'popup' }],
    [
      'open_display non-string macro',
      { type: 'open_display', file: 'a', target: 'tab', macros: { P: 1 } },
    ],
    ['write_pv without value', { type: 'write_pv', pvName: 'a' }],
    ['write_pv boolean value', { type: 'write_pv', pvName: 'a', value: true }],
    ['execute without command', { type: 'execute' }],
    ['execute numeric description', { type: 'execute', command: 'x', description: 3 }],
    ['open_webpage without url', { type: 'open_webpage' }],
    ['open_file without file', { type: 'open_file' }],
    ['run_script numeric file', { type: 'run_script', file: 3 }],
    ['run_script boolean description', { type: 'run_script', description: false }],
    ['maximize_display string fullScreen', { type: 'maximize_display', fullScreen: 'true' }],
    ['maximize_display numeric fullScreen', { type: 'maximize_display', fullScreen: 1 }],
    ['maximize_display null fullScreen', { type: 'maximize_display', fullScreen: null }],
  ])('rejects %s', (_label, v) => {
    expect(isAction(v)).toBe(false);
  });
});

describe('readActions', () => {
  it('returns props.actions when every entry is an Action', () => {
    expect(readActions({ actions: variants })).toEqual(variants);
  });

  it('returns [] when any entry fails the guard', () => {
    expect(readActions({ actions: [variants[0], { type: 'nope' }] })).toEqual([]);
  });

  it('returns [] when a window action sits beside an unknown type', () => {
    expect(
      readActions({
        actions: [{ type: 'reload_display' }, { type: 'maximize_display' }, { type: 'nope' }],
      })
    ).toEqual([]);
  });

  it('returns [] when maximize_display carries a non-boolean fullScreen', () => {
    expect(
      readActions({
        actions: [{ type: 'print_display' }, { type: 'maximize_display', fullScreen: 'yes' }],
      })
    ).toEqual([]);
  });

  it('returns [] when actions is absent or not an array', () => {
    expect(readActions({})).toEqual([]);
    expect(readActions({ actions: 'open_display' })).toEqual([]);
    expect(readActions({ actions: null })).toEqual([]);
  });

  it('returns [] for an empty actions list', () => {
    expect(readActions({ actions: [] })).toEqual([]);
  });
});
