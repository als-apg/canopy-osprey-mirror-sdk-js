/** `"scalar"` is a single computed value; `"timeseries"`/`"waveform"` are array-valued. */
export type FormulaKind = 'scalar' | 'timeseries' | 'waveform';

/**
 * A named screen-level formula evaluated by Canopy's Formula Engine.
 *
 * Formulas are referenced by name via the `formula://<name>` convention — from a
 * widget's channel prop (a "calc PV"), from a rule's PV binding
 * (`pvs[].name = "formula://<name>"`), or from a formula-driven rule
 * (`Rule.formula = "<name>"`). The reference is always just the name; the
 * `formula://` prefix marks it as a formula rather than a PV.
 *
 * `bindings` maps the placeholder names used in `expression` (e.g. `A`, `B`) to
 * the PV channels that feed them. Shape-compatible with the Formula Engine's `FormulaSpec`.
 *
 * The token `{prev}` in `expression` is the formula's own last answer (`initialValue`
 * until the first one, else 0), so no binding is named `prev`. A formula with `{prev}`
 * or `periodMs` is evaluated by the viewer in the page; the spec README says when.
 */
export interface FormulaDeclaration {
  readonly name: string;
  /** Defaults to `"scalar"` when omitted. */
  readonly kind?: FormulaKind;
  readonly expression: string;
  readonly bindings?: Readonly<Record<string, string>>;
  /**
   * The formula channel's value from the first frame until its first answer of any kind: a
   * result, a refusal, or an input without a value. It is never an answer for write safety
   * and never a fallback, and it never comes back once it has gone.
   */
  readonly initialValue?: number | string;
  /**
   * Evaluates the formula again every `periodMs` milliseconds (an integer, at least 100)
   * from the screen's start, besides on each binding update.
   */
  readonly periodMs?: number;
}

/** Marks a value as a formula reference rather than a PV. */
export const FORMULA_PREFIX = 'formula://';

/** Whether `value` is a `formula://` formula reference. */
export function isFormulaRef(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(FORMULA_PREFIX);
}

/** The bare name, with the `formula://` prefix stripped if present. */
export function formulaName(ref: string): string {
  return ref.startsWith(FORMULA_PREFIX) ? ref.slice(FORMULA_PREFIX.length) : ref;
}
