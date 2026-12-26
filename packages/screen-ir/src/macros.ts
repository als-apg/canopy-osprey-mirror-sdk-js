// Accepts either case — Canopy's convention is uppercase, but PyDM/EDM sources
// author lowercase/mixed-case macros (${dev}, ${signal}), which the runtime
// resolver substitutes fine. Must equal the copied schema's
// MacroDeclaration.name pattern; spec.test.ts checks it.
export const MACRO_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;

/**
 * Author-time declaration of a macro on a screen.
 *
 * - `default` is required for `kind: "screen"`, forbidden for `kind: "template"`.
 * - `name` must match {@link MACRO_NAME_PATTERN}.
 * - `hostValue` makes the viewer fill the macro at run time (see {@link MacroHostValue});
 *   a value passed for its name is ignored. With nothing to fill it from, `default` is used.
 * - `derivedFrom` makes the value the caller's value for another macro, rewritten by a
 *   regular expression (see {@link MacroDerivation}).
 */
export interface MacroDeclaration {
  readonly name: string;
  readonly default?: string;
  readonly description?: string;
  readonly hostValue?: MacroHostValue;
  readonly derivedFrom?: MacroDerivation;
}

/**
 * What a viewer fills a `hostValue` macro with. `file-name`, `file-path` and `file` are the
 * base name, the directory and the whole of the screen's `metadata.source.sourceFile`;
 * `start-time` and `start-date` are when the screen was opened, in caQtDM's formats.
 */
export type MacroHostValue = 'file-name' | 'file-path' | 'file' | 'start-time' | 'start-date';

/**
 * A macro whose value is the caller's value for `macro`, with every non-overlapping match
 * of `pattern` (an ECMAScript regular expression) replaced by `replacement`, as Qt's
 * `QString::replace` does: in `replacement`, `\N` is a back-reference and every other
 * character, `$` included, is literal. When `macro` has no value, or `pattern` doesn't
 * compile, the declaration's `default` is used.
 */
export interface MacroDerivation {
  readonly macro: string;
  readonly pattern: string;
  readonly replacement: string;
}

/**
 * Runtime macro values, supplied at instantiation. NEVER stored in the IR —
 * the IR holds templates; runtime resolves them to values.
 */
export type MacroValues = Readonly<Record<string, string>>;
