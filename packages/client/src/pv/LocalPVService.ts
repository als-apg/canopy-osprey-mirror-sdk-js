import type { PVService, PVData, PVListener } from './PVService.js';
import { AlarmSeverity } from '../alarm.js';
import type { PVWriteValue, WriteOutcome } from '../hare/types.js';
import { serviceOutcome } from '../hare/writeOutcome.js';

// ── loc:// URL grammar ──────────────────────────────────────────────────────
//
// Two spellings declare a local, and a bare `loc://<name>` refers to one:
//
// - `loc://<name>?type=<int|float|str|array>&init=<value>[&precision=<n>]` — what
//   the converter writes for EDM `LOC\name=<t>:<value>`, PyDM locals and caQtDM
//   soft channels. Query values are percent-decoded (the converter escapes `%`, `&`
//   and `+` in `init`); a malformed escape is kept as written. The optional
//   `precision` (an integer 0–100; anything else is ignored) is the display
//   precision the local reports: a number shows with that many fraction digits.
// - `loc://<name><VType>(init)` — the Phoebus form, as the converter keeps it
//   for `.bob` locals and hand-written screens carry it. `<VType>` and
//   `(init)` are each optional; the VType is read as Phoebus reads it, in any
//   case and by substring (`<vdouble>`, `<long>`). The
//   grammar is the converter's (`pydmconverter/bob/local_pv.py`), with one
//   difference: the converter parses after macro normalisation, while a URL
//   reaching this service may still hold an unresolved `$(NAME)` macro.
//
// `<VType>` and `(init)` are recognised only when the group closes at the end
// of the URL or right before `?`; otherwise the whole text before `?` is the
// name. The `(init)` group closes at the `)` that matches its `(`, counting
// nested parentheses and skipping double-quoted text, so in
// `loc://x(2)?type=str&init=f(a)` the group is `(2)`. A `(` that follows `$` opens a macro, never an initialiser, and a
// macro's `)` never closes one: `loc://a(1)$(M)` ends in a macro, so it is a
// name. An unresolved macro (`$(NAME)` or `${NAME}`) is never part of a
// `(init)` group: `loc://a($(M))` declares `a` with no initialiser, the
// identity the converter gives it too. A query `init` is taken as written,
// macros and all. Names are opaque strings — EDM
// scope prefixes (e.g. `${!W}` for window scope) ride along verbatim, which
// preserves EDM's sharing semantics within one rendered page. Every spelling
// of one name is the same local.

interface ParsedLocUrl {
  name: string;
  /** `type` of the query form. */
  type?: string;
  /** The text between `<` and `>` of the Phoebus form. */
  vtype?: string;
  /**
   * Initialiser text: the query's `init` value, percent-decoded, or the text
   * inside `(…)` verbatim; never `(…)` text holding an unresolved macro.
   */
  init?: string;
  /** The query's `precision`: an integer 0–100, the fraction digits a number shows with. */
  precision?: number;
}

/** The highest `precision=<n>` honoured — `Number.prototype.toFixed`'s own limit. */
const MAX_PRECISION = 100;

/** A `precision=<n>` value, or undefined when it is not an integer 0–100. */
function parsePrecision(text: string): number | undefined {
  if (!/^\d+$/.test(text)) return undefined;
  const precision = Number(text);
  return precision <= MAX_PRECISION ? precision : undefined;
}

/** True when `text` holds an unresolved `$(NAME)` or `${NAME}` macro. */
function holdsMacro(text: string): boolean {
  return text.includes('$(') || text.includes('${');
}

/** True when the last character of `text` is the `)` closing its last `$(` macro. */
function endsInMacro(text: string): boolean {
  const open = text.lastIndexOf('$(');
  return open !== -1 && text.indexOf(')', open + 2) === text.length - 1;
}

/** A query value percent-decoded, or as written when its escapes are malformed. */
function decodeQueryValue(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Index of the `)` that closes the `(` at the start of `text`, counting nested
 * parentheses and skipping double-quoted text (with `\` escapes), or -1 when the
 * group never closes.
 */
function groupEnd(text: string): number {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '\\') i += 1;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** `name[<VType>][(init)]`, or null when `text` does not end in such a group. */
function parseDeclaration(text: string): ParsedLocUrl | null {
  let at = 0;
  while (at < text.length) {
    const ch = text[at];
    if (ch === '<' || (ch === '(' && text[at - 1] !== '$')) break;
    at += 1;
  }
  if (at === text.length || endsInMacro(text)) return null;
  const out: ParsedLocUrl = { name: text.slice(0, at) };
  let rest = text.slice(at);
  if (rest[0] === '<') {
    const close = rest.indexOf('>');
    if (close === -1) return null;
    out.vtype = rest.slice(1, close).trim();
    rest = rest.slice(close + 1);
    if (rest === '') return out;
  }
  if (rest[0] !== '(' || groupEnd(rest) !== rest.length - 1) return null;
  const init = rest.slice(1, -1);
  if (!holdsMacro(init)) out.init = init;
  return out;
}

/** A parsed URL, and whether it declares in the Phoebus form (no query `type`). */
function parse(address: string): { parsed: ParsedLocUrl; phoebus: boolean } | null {
  if (!address.startsWith('loc://')) return null;
  const rest = address.slice('loc://'.length);
  // An initialiser may itself hold a `?`, so the whole text is tried first.
  const whole = parseDeclaration(rest);
  if (whole && !whole.name.includes('?')) return { parsed: whole, phoebus: true };
  const queryAt = rest.indexOf('?');
  if (queryAt === -1) return { parsed: { name: rest }, phoebus: false };
  const head = rest.slice(0, queryAt);
  const out: ParsedLocUrl = parseDeclaration(head) ?? { name: head };
  for (const pair of rest.slice(queryAt + 1).split('&')) {
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    const key = pair.slice(0, eq);
    const value = decodeQueryValue(pair.slice(eq + 1));
    if (key === 'type') out.type = value;
    else if (key === 'init' && out.init === undefined) out.init = value;
    else if (key === 'precision' && out.precision === undefined) {
      const precision = parsePrecision(value);
      if (precision !== undefined) out.precision = precision;
    }
  }
  return { parsed: out, phoebus: false };
}

export function parseLocUrl(address: string): ParsedLocUrl | null {
  return parse(address)?.parsed ?? null;
}

// ── Declared types ──────────────────────────────────────────────────────────

/** What a declaration says its local holds; `unsupported` is a VType with no local form. */
type LocalType = 'number' | 'string' | 'number[]' | 'string[]' | 'unsupported';
type LocalValue = number | string | number[] | string[];

/**
 * Phoebus `ValueHelper.parseType`: the first of these names the VType holds, in
 * any case (`<vdouble>`, `<long>`, `<String>`); `VEnum` is a number here.
 */
const VTYPES: readonly (readonly [string, LocalType])[] = [
  ['doublearray', 'number[]'],
  ['double', 'number'],
  ['stringarray', 'string[]'],
  ['string', 'string'],
  ['enum', 'number'],
  ['long', 'number'],
  ['int', 'number'],
];

function vtypeMatch(vtype: string): readonly [string, LocalType] | undefined {
  const lower = vtype.toLowerCase();
  return VTYPES.find(([name]) => lower.includes(name));
}

function vtypeOf(vtype: string): LocalType {
  return vtypeMatch(vtype)?.[1] ?? 'unsupported';
}

/**
 * Fraction digits Phoebus shows for a local number: its local PVs carry a
 * display of precision 3, so `loc://g(1.5)` reads 1.500.
 */
const PHOEBUS_PRECISION = 3;

const QUERY_TYPES: Record<string, LocalType> = { int: 'number', float: 'number', str: 'string' };

/** The type a URL names, or undefined when it names none (the value then decides). */
function declaredType(parsed: ParsedLocUrl): LocalType | undefined {
  if (parsed.vtype !== undefined) {
    return vtypeOf(parsed.vtype);
  }
  if (parsed.type !== undefined && Object.hasOwn(QUERY_TYPES, parsed.type)) {
    return QUERY_TYPES[parsed.type];
  }
  return undefined;
}

/** Split on commas outside single or double quotes. */
function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ',') {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/** Strip one pair of matching quotes around the trimmed text. */
function unquote(literal: string): { text: string; quoted: boolean } {
  const text = literal.trim();
  const first = text[0];
  if (text.length >= 2 && first === text[text.length - 1] && (first === '"' || first === "'")) {
    return { text: text.slice(1, -1), quoted: true };
  }
  return { text, quoted: false };
}

function coerceQueryInit(type: string | undefined, raw: string): number | string {
  if (type === 'str') return raw;
  const num = Number(raw);
  return Number.isFinite(num) ? num : raw;
}

/** The value a `(…)` initialiser stands for under `type`. */
function coerceLiteral(type: LocalType | undefined, raw: string): LocalValue {
  if (type === 'number[]' || type === 'string[]') {
    const items =
      raw.trim() === '' ? [] : splitTopLevelCommas(raw).map((item) => unquote(item).text);
    return type === 'string[]' ? items : items.map(Number);
  }
  // A VEnum initialiser may list its labels after the index; the index is the value.
  const { text, quoted } = unquote(type === 'number' ? splitTopLevelCommas(raw)[0]! : raw);
  if (type === 'string' || quoted || text === '') return text;
  const num = Number(text);
  return Number.isFinite(num) ? num : text;
}

function initialValue(parsed: ParsedLocUrl, type: LocalType | undefined): LocalValue | undefined {
  if (parsed.init === undefined) return undefined;
  // Only the Phoebus form quotes and lists; a query value is taken as decoded.
  if (parsed.vtype === undefined && parsed.type !== undefined) {
    return coerceQueryInit(parsed.type, parsed.init);
  }
  return coerceLiteral(type, parsed.init);
}

function kindOf(value: LocalValue): PVData['valueKind'] {
  if (Array.isArray(value)) return 'waveform';
  return typeof value === 'number' ? 'scalar' : 'string';
}

/**
 * A written value as a local holds it: a boolean as 1 or 0, an array of
 * numbers as `number[]`, any other array as the text of each item (a boolean
 * item is 1 or 0 either way).
 */
function storedValue(value: PVWriteValue): LocalValue {
  if (!Array.isArray(value)) return typeof value === 'boolean' ? Number(value) : value;
  const items = value.map((item) => (typeof item === 'boolean' ? Number(item) : item));
  return items.every((item) => typeof item === 'number') ? (items as number[]) : items.map(String);
}

/**
 * Whether a Phoebus declaration makes a scalar number: a numeric VType other
 * than an enum (which Phoebus shows by its label), or no VType and a number.
 */
function showsAsNumber(
  parsed: ParsedLocUrl,
  type: LocalType | undefined,
  value: LocalValue | undefined
): boolean {
  if (parsed.vtype !== undefined) {
    return type === 'number' && vtypeMatch(parsed.vtype)?.[0] !== 'enum';
  }
  return typeof value === 'number';
}

/** The text and precision a value shows with on `pv`. */
function display(pv: LocalPV, value: LocalValue): Pick<PVData, 'displayValue' | 'precision'> {
  if (pv.precision !== undefined && typeof value === 'number') {
    return { displayValue: value.toFixed(pv.precision), precision: pv.precision };
  }
  if (pv.numbers === 'phoebus' && typeof value === 'number') {
    return { displayValue: value.toFixed(PHOEBUS_PRECISION), precision: PHOEBUS_PRECISION };
  }
  return { displayValue: String(value), precision: 0 };
}

interface LocalPV {
  data: PVData;
  initialized: boolean;
  /** The first type a declaration named for this local; later ones must agree. */
  type?: LocalType;
  /**
   * How a number shows, fixed by the first declaration that types or
   * initialises the local: `phoebus` (3 fraction digits) for a number declared
   * in the Phoebus form, `plain` otherwise; unset until then.
   */
  numbers?: 'phoebus' | 'plain';
  /**
   * The `precision=<n>` the same first declaration stated: a number shows with
   * that many fraction digits, whatever spelling later reads or writes it.
   */
  precision?: number;
  listeners: Set<PVListener>;
}

/**
 * Client-side local PVs (the EDM `LOC\` paradigm): screen-scoped scratch
 * variables that widgets write and rules read, never touching a gateway.
 *
 * - A declaring URL (`?type=…&init=…` or `<VType>(init)`) initializes the PV
 *   on first sight; later declarations are ignored (first-wins, PyDM
 *   semantics). Short-form references before any declaration read as
 *   disconnected until one arrives or something puts a value.
 * - Each spelling keeps its source's display: a scalar number declared in
 *   the Phoebus form shows with 3 fraction digits (`loc://g(1.5)` reads
 *   1.500, as in Phoebus), before and after writes; the query form shows a
 *   number as written (`1.5`). The first declaration that types or
 *   initialises a local decides, and a `precision=<n>` it states holds for
 *   every spelling: `loc://p?type=float&init=2.5&precision=3` reads 2.500, as
 *   does a bare `loc://p`, before and after writes.
 * - A declaration that cannot be honoured — a VType with no local form, or a
 *   type other than the one first declared for the name — is ignored with one
 *   `console.warn` per name. Nothing throws: `PVService` has no error channel.
 * - Scope is the service instance. The composition root owns one per page
 *   and calls `clear()` when the screen changes, mirroring EDM's
 *   window-local lifetime.
 * - `submit()` writes like `put()` and resolves the `confirmed` row: there is
 *   no server, binding or confirmation policy behind a local.
 */
export class LocalPVService implements PVService {
  private pvs = new Map<string, LocalPV>();
  private warned = new Set<string>();
  private _connected = false;

  get isConnected() {
    return this._connected;
  }

  connect() {
    this._connected = true;
  }

  disconnect() {
    this._connected = false;
  }

  /** Drop every local (screen change); active listeners see disconnected. */
  clear() {
    for (const pv of this.pvs.values()) {
      pv.data = { ...pv.data, connected: false };
      pv.initialized = false;
      pv.type = undefined;
      pv.numbers = undefined;
      pv.precision = undefined;
      for (const listener of pv.listeners) listener(pv.data);
    }
    // Keep entries with live listeners so re-declarations reattach; drop idle ones.
    for (const [name, pv] of this.pvs) {
      if (pv.listeners.size === 0) this.pvs.delete(name);
    }
    this.warned.clear();
  }

  private warnOnce(name: string, message: string) {
    if (this.warned.has(name)) return;
    this.warned.add(name);
    console.warn(`loc://${name}: ${message}`);
  }

  private entry(address: string): LocalPV {
    const { parsed, phoebus } = parse(address) ?? { parsed: { name: address }, phoebus: false };
    let pv = this.pvs.get(parsed.name);
    if (!pv) {
      pv = {
        initialized: false,
        listeners: new Set(),
        data: {
          value: 0,
          displayValue: '---',
          severity: AlarmSeverity.NO_ALARM,
          connected: false,
          timestamp: Date.now(),
          units: '',
          precision: 0,
          lowerLimit: 0,
          upperLimit: 0,
        },
      };
      this.pvs.set(parsed.name, pv);
    }
    const type = declaredType(parsed);
    if (type === 'unsupported') {
      this.warnOnce(
        parsed.name,
        `local PV type ${parsed.vtype} is not supported; declaration ignored`
      );
      return pv;
    }
    if (type !== undefined) {
      if (pv.type !== undefined && pv.type !== type) {
        this.warnOnce(
          parsed.name,
          `declared again as ${type}, already declared as ${pv.type}; the first declaration wins`
        );
        return pv;
      }
      pv.type = type;
    }
    const value = pv.initialized ? undefined : initialValue(parsed, type);
    if (pv.numbers === undefined && (type !== undefined || value !== undefined)) {
      pv.numbers = phoebus && showsAsNumber(parsed, type, value) ? 'phoebus' : 'plain';
      pv.precision = parsed.precision;
    }
    if (value !== undefined) {
      pv.initialized = true;
      pv.data = {
        ...pv.data,
        value,
        ...display(pv, value),
        valueKind: kindOf(value),
        connected: true,
        timestamp: Date.now(),
      };
      for (const listener of pv.listeners) listener(pv.data);
    }
    return pv;
  }

  /** `SubscribeOptions` have no meaning here (no value is a CHAR array) and are ignored. */
  subscribe(pvName: string, listener: PVListener): () => void {
    const pv = this.entry(pvName);
    pv.listeners.add(listener);
    listener(pv.data);
    return () => {
      pv.listeners.delete(listener);
    };
  }

  put(pvName: string, value: number | string | boolean) {
    this.store(pvName, storedValue(value));
  }

  /**
   * Write `value` at once, as `put()` does, and resolve `confirmed`
   * ("written", no status or code). The local holds what was written, so
   * nothing is left to check; `SubmitOptions` (binding, confirmation, origin,
   * timeout) have no meaning here and are ignored.
   */
  submit(pvName: string, value: PVWriteValue): Promise<WriteOutcome> {
    this.store(pvName, storedValue(value));
    return Promise.resolve(serviceOutcome('confirmed'));
  }

  private store(pvName: string, value: LocalValue) {
    const pv = this.entry(pvName);
    pv.initialized = true;
    pv.data = {
      ...pv.data,
      value,
      ...display(pv, value),
      valueKind: kindOf(value),
      connected: true,
      timestamp: Date.now(),
    };
    for (const listener of pv.listeners) listener(pv.data);
  }

  /** `SubscribeOptions` are ignored, as on `subscribe()`. */
  getSnapshot(pvName: string): PVData | undefined {
    const parsed = parseLocUrl(pvName) ?? { name: pvName };
    return this.pvs.get(parsed.name)?.data;
  }
}
