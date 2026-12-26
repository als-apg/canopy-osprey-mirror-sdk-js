import { AlarmSeverity } from '../alarm.js';
import type { PVData, PVListener, PVService, SubscribeOptions } from '../pv/PVService.js';
import { DISCONNECTED_PV } from '../pv/PVService.js';
import { canopyFetch } from '../rest/canopyFetch.js';
import type { FetchLike, WebSocketFactory } from '../transport.js';
import {
  ResilientSocket,
  describeSocketError,
  errorMessage,
  toServiceStatus,
} from '../ws/ResilientSocket.js';
import type { SocketFrame, SocketStatus } from '../ws/ResilientSocket.js';
import type {
  HareAlarmSeverity,
  HareBackend,
  HareHeartbeatFrame,
  HareHeartbeatState,
  HareReachable,
  HareServerFrame,
  HareWrites,
  PVMetaDTO,
  PVValueDTO,
  PVWriteOrigin,
  PVWriteRequestDTO,
  PVWriteResultDTO,
  PVWriteValue,
  SubmitOptions,
  WriteOutcome,
} from './types.js';
import { ValueKind } from './types.js';
import {
  WRITE_OUTCOME_NOT_SENT_DETAIL,
  clientOutcome,
  outcomeFromResponse,
} from './writeOutcome.js';

export type { FetchLike, WebSocketFactory, WebSocketLike } from '../transport.js';

export type HareConnectionStatus = 'idle' | 'connecting' | 'connected' | 'disconnected';

export interface HareError {
  code: string;
  message: string;
}

export interface HarePVServiceOptions {
  /** ws(s):// URL of the live endpoint, e.g. wss://host/hare/v1/ws/pvs */
  url: string;
  /** Appended as ?api_key= on the WS URL; sent as X-API-Key on REST writes. */
  apiKey?: string;
  /** Override the REST endpoint base for writes, e.g. https://host/hare/v1/pvs. Default: derived from `url` (ws->http, wss->https, trailing /ws/pvs -> /pvs, query stripped). */
  httpPvsBaseUrl?: string;
  /** Capped backoff schedule; the attempt counter resets once the server sends a frame on a new connection. Default [1000, 2000, 4000, 8000, 15000]. */
  reconnectDelaysMs?: number[];
  /** Client ping period while connected. Default 15000. */
  pingIntervalMs?: number;
  /** If no server frame arrives within this window after a ping, the socket is considered dead and closed (triggering reconnect). Default 10000. */
  pongTimeoutMs?: number;
  /** Injectable for tests / Node consumers. Default: globalThis.WebSocket. */
  webSocketFactory?: WebSocketFactory;
  /**
   * Close codes after which the service stops reconnecting (status
   * `disconnected`, `onError` with `ws_terminal_close`) until `connect()` is
   * called again. Default `[1008]` (Canopy's "invalid API key", or a key not
   * scoped to this module). Browsers report a rejected handshake as 1006,
   * which never stops the service; pass `[]` to always reconnect.
   */
  terminalCloseCodes?: number[];
  /** Injectable for tests / Node consumers. Default: globalThis.fetch. */
  fetchFn?: FetchLike;
  onError?: (error: HareError) => void;
  onStatusChange?: (status: HareConnectionStatus) => void;
  /**
   * Fired when a heartbeat's backend identity, or its reachability and
   * write-state claims (`reachable`, `writes`), differ from the last ones
   * this socket reported. Every socket's first heartbeat counts, even when
   * it repeats the previous socket's. Fires before the same heartbeat's
   * `onHeartbeat`.
   */
  onBackendChange?: (backend: HareBackend) => void;
  /**
   * Fired whenever `heartbeat()` changes: the current socket's first
   * heartbeat (even when the backend identity is unchanged), a new binding,
   * or the socket closing.
   */
  onHeartbeat?: (state: HareHeartbeatState) => void;
  /**
   * Time budget of one `submit()` request, from the send; past it the outcome
   * is `unknown`. A request whose `timeoutS` asks the server for longer gets
   * that long plus 5 s instead. Default 35000.
   */
  putTimeoutMs?: number;
}

/** Options accepted by {@link HarePVService.write}. */
export interface HareWriteOptions {
  wait?: boolean;
  timeoutS?: number;
}

const DEFAULT_PUT_TIMEOUT_MS = 35000;

/**
 * Time added to a request's own `timeoutS` for the server's reply to come
 * back, when that timeout is longer than `putTimeoutMs`.
 */
const PUT_REPLY_MARGIN_MS = 5000;

/**
 * Most PV names put in one subscribe/unsubscribe frame. Hare silently
 * truncates a subscribe frame past its `max_pvs_per_message` (5000 by
 * default), so larger batches are split well below that.
 */
const MAX_PVS_PER_FRAME = 1000;

type PendingOpType = 'subscribe' | 'unsubscribe';

/** The form a PV is subscribed in on the wire: `numbers` sends `charArrays: "numbers"`. */
type WireForm = 'default' | 'numbers';

interface PendingOp {
  type: PendingOpType;
  pvName: string;
  /** Cleared when a later unsubscribe replaces or cancels this subscribe before it was sent. */
  live: boolean;
  /** A subscribe's form: the latest one asked for before the flush. */
  form: WireForm;
  /**
   * True for a subscribe of a PV the server does not hold (its first
   * listener): a later unsubscribe cancels it. A form change of a held PV is
   * never cancelled, only replaced by the unsubscribe.
   */
  isNew: boolean;
}

/** One `submit()` call waiting for, or holding, its PV's write slot. */
interface QueuedWrite {
  value: PVWriteValue;
  /** Binding sent with the request (null: omitted). */
  binding: string | null;
  origin: PVWriteOrigin | undefined;
  timeoutS: number | undefined;
  /** How long its request may go unanswered before the outcome is `unknown` (see `writeBudgetMs`). */
  budgetMs: number;
  /** Sent as `confirmed: true` when a person confirmed the write. */
  confirmed: boolean;
  /** The connection and its heartbeat binding at call time: a pending write is dropped when either changed. */
  connection: number;
  heartbeatBinding: string | null;
  resolve: (outcome: WriteOutcome) => void;
  /** Earlier pending calls this one superseded; they resolve with its outcome, coalesced. */
  superseded: Array<(outcome: WriteOutcome) => void>;
  /** While the value waits: drops it unsent once `budgetMs` has passed since its `submit()`. */
  waitTimer?: ReturnType<typeof setTimeout>;
}

/** A PV's write slot: present while one request is in flight; `pending` is the latest value waiting. */
interface WriteSlot {
  pending: QueuedWrite | null;
}

function settleWrite(entry: QueuedWrite, outcome: WriteOutcome): void {
  entry.resolve(outcome);
  for (const resolve of entry.superseded) {
    resolve({ ...outcome, coalesced: true });
  }
}

/** Run `fn` after the current synchronous work, before any timer or I/O callback. */
function scheduleMicrotask(fn: () => void): void {
  const qm = (globalThis as { queueMicrotask?: (cb: () => void) => void }).queueMicrotask;
  if (typeof qm === 'function') {
    qm(fn);
  } else {
    void Promise.resolve().then(fn);
  }
}

const SEVERITY_MAP: Record<HareAlarmSeverity, AlarmSeverity> = {
  NO_ALARM: AlarmSeverity.NO_ALARM,
  MINOR: AlarmSeverity.MINOR,
  MAJOR: AlarmSeverity.MAJOR,
  INVALID: AlarmSeverity.INVALID,
};

/** Derive the default REST write base from the WS URL (ws/wss -> http/https, strip query, /ws/pvs -> /pvs). */
function deriveHttpPvsBaseUrl(wsUrl: string): string {
  let base = wsUrl.split('#')[0]!.split('?')[0]!;
  base = base.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:');
  base = base.replace(/\/ws\/pvs\/?$/i, '/pvs');
  return base;
}

/** Percent-encode each path segment individually so ca://.../pva:// prefixes survive as literal segments. */
function encodePvNameForPath(pvName: string): string {
  return pvName.split('/').map(encodeURIComponent).join('/');
}

function defaultFetchFn(): FetchLike | undefined {
  return (globalThis as { fetch?: FetchLike }).fetch;
}

/**
 * `PVService` implementation over Canopy Hare's live-PV WebSocket
 * (`WS /hare/v1/ws/pvs`) with REST writes (`PUT /hare/v1/pvs/{pv}`).
 *
 * The connection (capped-backoff reconnect, ping/pong liveness, orphaned
 * socket guards) is a {@link ResilientSocket}; this class handles the Hare
 * protocol on top: one `subscribe` frame for every PV with listeners on each
 * (re)open, subscribe/unsubscribe calls batched per tick, `initial`/`diff`
 * frames into `PVData` snapshots, heartbeat frames into the backend identity
 * and the per-socket heartbeat state `submit()` checks, and every listener
 * given a disconnected copy when the socket drops.
 *
 * Framework- and environment-agnostic: takes an injectable `WebSocketFactory`
 * / `FetchLike` so it runs unmodified in browsers, Node, and tests.
 */
export class HarePVService implements PVService {
  private readonly httpPvsBaseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetchFn: FetchLike | undefined;
  private readonly onErrorCallback: ((error: HareError) => void) | undefined;
  private readonly onStatusChangeCallback: ((status: HareConnectionStatus) => void) | undefined;
  private readonly onBackendChangeCallback: ((backend: HareBackend) => void) | undefined;
  private readonly onHeartbeatCallback: ((state: HareHeartbeatState) => void) | undefined;
  private readonly putTimeoutMs: number;
  private readonly socket: ResilientSocket;

  // Listeners and snapshots of the default form, and of the numbers form
  // (`charArrays: 'numbers'`). A PV is held while either form has a listener,
  // on one wire subscription whose form is `numbers` while any listener asks.
  private listeners = new Map<string, Set<PVListener>>();
  private snapshots = new Map<string, PVData>();
  private numberListeners = new Map<string, Set<PVListener>>();
  private numberSnapshots = new Map<string, PVData>();
  private metas = new Map<string, PVMetaDTO>();
  // Per PV of the current socket: the form of the last subscribe sent.
  private sentForms = new Map<string, WireForm>();

  private _status: HareConnectionStatus = 'idle';
  // Identity from the last heartbeat; kept across disconnects (the link
  // state is reported separately through status).
  private backend: HareBackend | null = null;
  // True once the current socket has reported `backend`; a new socket's first
  // heartbeat therefore always counts as a change.
  private backendReported = false;
  // The socket itself lives in ResilientSocket; each open gets a new number,
  // null while no socket is open. Heartbeat state and queued writes compare it
  // to tell the current socket from an earlier one.
  private openCount = 0;
  private connection: number | null = null;
  // The connection that delivered the last heartbeat, and that heartbeat's
  // binding: `heartbeat()` is "seen" only while it is the current open one.
  private heartbeatConnection: number | null = null;
  private heartbeatBinding: string | null = null;
  // One write slot per PV with a submit() request in flight.
  private writeSlots = new Map<string, WriteSlot>();

  // Subscribe/unsubscribe ops issued while the socket is open, in call order,
  // flushed as few frames as possible at the end of the current tick (a screen
  // mounting hundreds of widgets in one commit sends one frame, not hundreds).
  // `pendingByName` holds each name's latest pending op.
  private pendingOps: PendingOp[] = [];
  private pendingByName = new Map<string, PendingOp>();
  private flushScheduled = false;

  constructor(options: HarePVServiceOptions) {
    this.apiKey = options.apiKey;
    this.httpPvsBaseUrl = options.httpPvsBaseUrl ?? deriveHttpPvsBaseUrl(options.url);
    this.fetchFn = options.fetchFn ?? defaultFetchFn();
    this.onErrorCallback = options.onError;
    this.onStatusChangeCallback = options.onStatusChange;
    this.onBackendChangeCallback = options.onBackendChange;
    this.onHeartbeatCallback = options.onHeartbeat;
    this.putTimeoutMs = options.putTimeoutMs ?? DEFAULT_PUT_TIMEOUT_MS;
    this.socket = new ResilientSocket({
      url: options.url,
      apiKey: options.apiKey,
      reconnectDelaysMs: options.reconnectDelaysMs,
      pingIntervalMs: options.pingIntervalMs,
      pongTimeoutMs: options.pongTimeoutMs,
      webSocketFactory: options.webSocketFactory,
      terminalCloseCodes: options.terminalCloseCodes,
      label: 'HarePVService',
      onOpen: () => this.handleOpen(),
      onFrame: (frame) => this.handleFrame(frame),
      onClose: () => this.handleSocketClose(),
      onStatusChange: (status) => this.handleSocketStatus(status),
      onError: (error) =>
        this.reportError({ code: error.code, message: describeSocketError(error, 'live') }),
    });
  }

  // ── PVService lifecycle ────────────────────────────────────────────────

  get isConnected(): boolean {
    return this._status === 'connected';
  }

  get status(): HareConnectionStatus {
    return this._status;
  }

  connect(): void {
    this.socket.connect();
  }

  disconnect(): void {
    this.socket.close();
    this.clearPending();
    this.forgetWire();
    this.connection = null;
    this.forgetHeartbeat();
    this.markAllDisconnected();
  }

  // ── Subscriptions ───────────────────────────────────────────────────────

  /**
   * Listen to `pvName`. With `options.charArrays === 'numbers'` the listener
   * gets the numbers form: a CA CHAR array's bytes (`numbers[pv]` of each
   * frame). A frame without them gives the same value as the default form (a
   * channel that is not a CHAR array, or a server without the option), except
   * that the text of a CHAR array, which the server marks (`charArray` in
   * `data[pv]`, with `valueKind` `string`), never reaches such a listener.
   * The PV is subscribed once on the wire, in the numbers form while any
   * listener asks for it.
   */
  subscribe(pvName: string, listener: PVListener, options?: SubscribeOptions): () => void {
    const numbers = options?.charArrays === 'numbers';
    const wasHeld = this.isHeld(pvName);
    const hadNumbers = this.numberListeners.has(pvName);
    const listeners = numbers ? this.numberListeners : this.listeners;
    const snapshots = numbers ? this.numberSnapshots : this.snapshots;
    let set = listeners.get(pvName);
    if (!set) {
      set = new Set();
      listeners.set(pvName, set);
    }
    set.add(listener);

    let snapshot = snapshots.get(pvName);
    const linkDown =
      this._status === 'disconnected' || (this._status === 'connecting' && this.openCount > 0);
    if (!snapshot && linkDown) {
      // The link is down, or coming back after a socket had opened: say so at
      // once instead of leaving the PV silent until the next connect.
      snapshot = disconnectedCopy(DISCONNECTED_PV, undefined);
      snapshots.set(pvName, snapshot);
    }
    if (snapshot) {
      listener(snapshot);
    }

    // Queued only while a socket is open; otherwise the next open
    // resubscribes every held PV in its form.
    if (this.connection !== null) {
      if (!wasHeld) {
        this.enqueueSubscribe(pvName, this.formOf(pvName), true);
      } else if (numbers && !hadNumbers) {
        this.enqueueSubscribe(pvName, 'numbers', false);
      }
    }

    return () => {
      const subs = listeners.get(pvName);
      if (!subs) return;
      subs.delete(listener);
      if (subs.size > 0) return;
      listeners.delete(pvName);
      if (numbers) {
        this.numberSnapshots.delete(pvName);
      }
      if (!this.isHeld(pvName)) {
        this.snapshots.delete(pvName);
        this.numberSnapshots.delete(pvName);
        this.metas.delete(pvName);
        if (this.connection !== null) {
          this.enqueueUnsubscribe(pvName);
        }
      } else if (numbers && this.connection !== null) {
        this.enqueueSubscribe(pvName, 'default', false);
      }
    };
  }

  /** The latest data in the form `options` asks for (see `subscribe()`); undefined when there is none. */
  getSnapshot(pvName: string, options?: SubscribeOptions): PVData | undefined {
    return options?.charArrays === 'numbers'
      ? this.numberSnapshots.get(pvName)
      : this.snapshots.get(pvName);
  }

  getMeta(pvName: string): PVMetaDTO | undefined {
    return this.metas.get(pvName);
  }

  /** Backend identity of the last heartbeat received, or null before the first one. */
  getBackend(): HareBackend | null {
    return this.backend ? copyBackend(this.backend) : null;
  }

  /**
   * Heartbeat state of the current socket: `seen` once it is open and has
   * delivered a heartbeat, with that heartbeat's binding. Resets on every
   * close. Changes are reported through `onHeartbeat` (a binding change also
   * through `onBackendChange`, a close through `onStatusChange`).
   */
  heartbeat(): HareHeartbeatState {
    const seen =
      this.connection !== null &&
      this.socket.status === 'connected' &&
      this.heartbeatConnection === this.connection;
    return { seen, binding: seen ? this.heartbeatBinding : null };
  }

  // ── Writes ──────────────────────────────────────────────────────────────

  /**
   * Fire-and-forget `write()` for the `PVService` interface; a failure is
   * reported through `onError` (`write_failed`).
   *
   * Legacy, unchecked path: see `write()`. Writes a person makes from a screen
   * must go through `submit()`.
   */
  put(pvName: string, value: number | string | boolean): void {
    this.write(pvName, value).catch((err: unknown) => {
      this.reportError({ code: 'write_failed', message: errorMessage(err) });
    });
  }

  /**
   * PUT one value and reject with a `CanopyError` on failure.
   *
   * Legacy, unchecked path, kept for scripts and existing callers. It sends no
   * heartbeat binding (so the server cannot refuse a write aimed at a control
   * target that changed meanwhile), follows redirects, does not serialise
   * writes per PV and does not map the reply to a write outcome. Writes a person
   * makes from a screen must go through `submit()`.
   */
  async write(pvName: string, value: PVWriteValue, options?: HareWriteOptions): Promise<void> {
    const fetchFn = this.fetchFn;
    if (!fetchFn) {
      throw new Error(
        'HarePVService.write: no fetch implementation available (inject `fetchFn` or run in an environment with global fetch).'
      );
    }

    const body: PVWriteRequestDTO = { value };
    if (options?.wait !== undefined) {
      body.wait = options.wait;
    }
    if (options?.timeoutS !== undefined) {
      body.timeout = options.timeoutS;
    }

    // Failures surface as CanopyError carrying the backend's {code, detail}
    // envelope (see ../rest/canopyFetch.ts), which builds the same URL and
    // headers as pvWriteRequest() from this connection and path.
    const { connection, path } = this.pvWriteRequest(pvName);
    await canopyFetch<PVWriteResultDTO | undefined>({ ...connection, fetch: fetchFn }, path, {
      method: 'PUT',
      body,
    });
  }

  /**
   * Write one value with the write-outcome client discipline; never rejects.
   *
   * - Answers `target-changed` with no request unless the current
   *   socket is open and has delivered a heartbeat.
   * - Sends `options.binding`, or else the current heartbeat binding at call
   *   time; a null binding is omitted from the body. Sends `confirmed: true`
   *   when `options.confirmed` is true, else no `confirmed` key.
   * - One request in flight per PV. A value submitted meanwhile waits; a newer
   *   one supersedes it, and the superseded call resolves with the newer one's
   *   outcome and `coalesced: true`. A waiting value whose socket closed or
   *   whose heartbeat binding changed resolves `target-changed` with no request.
   *   A value still waiting once its own time budget has passed since its
   *   `submit()` call resolves `client-unknown` with
   *   `WRITE_OUTCOME_NOT_SENT_DETAIL` and is never sent; the request ahead of
   *   it keeps the slot.
   * - Never retries. No reply within the time budget of the send resolves
   *   `client-unknown`; the PV's slot stays held until that request settles.
   *   The budget is `putTimeoutMs`, or `options.timeoutS` plus 5 s when that
   *   is longer, so the server's own timeout runs out first.
   */
  submit(pvName: string, value: PVWriteValue, options: SubmitOptions = {}): Promise<WriteOutcome> {
    const hb = this.heartbeat();
    const connection = this.connection;
    if (!hb.seen || connection === null) {
      return Promise.resolve(clientOutcome('target-changed'));
    }
    return new Promise<WriteOutcome>((resolve) => {
      const entry: QueuedWrite = {
        value,
        binding: options.binding !== undefined ? options.binding : hb.binding,
        origin: options.origin,
        timeoutS: options.timeoutS,
        budgetMs: this.writeBudgetMs(options.timeoutS),
        confirmed: options.confirmed === true,
        connection,
        heartbeatBinding: hb.binding,
        resolve,
        superseded: [],
      };
      const slot = this.writeSlots.get(pvName);
      if (!slot) {
        this.writeSlots.set(pvName, { pending: null });
        this.dispatchWrite(pvName, entry);
        return;
      }
      const previous = slot.pending;
      if (previous) {
        clearTimeout(previous.waitTimer);
        entry.superseded = [...previous.superseded, previous.resolve];
      }
      slot.pending = entry;
      // The request ahead may hang far longer than this value should wait:
      // past its own budget it is dropped, so it is never sent late.
      entry.waitTimer = setTimeout(() => {
        if (slot.pending !== entry) return;
        slot.pending = null;
        settleWrite(entry, {
          ...clientOutcome('client-unknown'),
          detail: WRITE_OUTCOME_NOT_SENT_DETAIL,
        });
      }, entry.budgetMs);
    });
  }

  /** Send `entry` now (its PV's slot is held) and settle it on reply or timeout. */
  private dispatchWrite(pvName: string, entry: QueuedWrite): void {
    let settled = false;
    const finish = (outcome: WriteOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settleWrite(entry, outcome);
    };
    const timer = setTimeout(() => finish(clientOutcome('client-unknown')), entry.budgetMs);
    void this.sendWriteRequest(pvName, entry).then((outcome) => {
      finish(outcome);
      this.releaseWriteSlot(pvName);
    });
  }

  /**
   * How long a request with this `timeoutS` may go unanswered:
   * `putTimeoutMs`, or the server's timeout plus `PUT_REPLY_MARGIN_MS` when
   * that is longer. A `timeoutS` that is not a positive number is ignored here
   * (the server rejects it).
   */
  private writeBudgetMs(timeoutS: number | undefined): number {
    if (timeoutS === undefined || !Number.isFinite(timeoutS) || timeoutS <= 0) {
      return this.putTimeoutMs;
    }
    return Math.max(this.putTimeoutMs, timeoutS * 1000 + PUT_REPLY_MARGIN_MS);
  }

  /** The request settled: send the PV's pending value, if it is still valid, or free the slot. */
  private releaseWriteSlot(pvName: string): void {
    const slot = this.writeSlots.get(pvName);
    if (!slot) return;
    const next = slot.pending;
    slot.pending = null;
    if (!next) {
      this.writeSlots.delete(pvName);
      return;
    }
    clearTimeout(next.waitTimer);
    const hb = this.heartbeat();
    if (!hb.seen || this.connection !== next.connection || hb.binding !== next.heartbeatBinding) {
      this.writeSlots.delete(pvName);
      settleWrite(next, clientOutcome('target-changed'));
      return;
    }
    this.dispatchWrite(pvName, next);
  }

  /** Resolve every waiting value `target-changed` (its socket closed or its binding changed); in-flight requests run on. */
  private dropPendingWrites(keep: (entry: QueuedWrite) => boolean): void {
    for (const slot of this.writeSlots.values()) {
      const entry = slot.pending;
      if (entry && !keep(entry)) {
        slot.pending = null;
        clearTimeout(entry.waitTimer);
        settleWrite(entry, clientOutcome('target-changed'));
      }
    }
  }

  /**
   * Where a PUT of `pvName` goes and how it authenticates, for `write()` (as
   * a connection and path for `canopyFetch`) and `submit()` (as a full URL and
   * JSON headers).
   */
  private pvWriteRequest(pvName: string): {
    connection: { baseUrl: string; apiKey: string | undefined };
    path: string;
    url: string;
    headers: Record<string, string>;
  } {
    const path = `/${encodePvNameForPath(pvName)}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    if (this.apiKey) headers['X-API-Key'] = this.apiKey;
    return {
      connection: { baseUrl: this.httpPvsBaseUrl, apiKey: this.apiKey },
      path,
      url: `${this.httpPvsBaseUrl.replace(/\/+$/, '')}${path}`,
      headers,
    };
  }

  /** One PUT; resolves its write outcome and never rejects. */
  private async sendWriteRequest(pvName: string, entry: QueuedWrite): Promise<WriteOutcome> {
    try {
      const fetchFn = this.fetchFn;
      if (!fetchFn) return clientOutcome('client-unknown');
      const body: PVWriteRequestDTO = { value: entry.value };
      if (entry.timeoutS !== undefined) body.timeout = entry.timeoutS;
      if (entry.binding !== null) body.binding = entry.binding;
      if (entry.origin !== undefined) body.origin = entry.origin;
      if (entry.confirmed) body.confirmed = true;
      const { url, headers } = this.pvWriteRequest(pvName);
      // A redirect is never followed: a login page behind it would read as a 2xx.
      const res = await fetchFn(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify(body),
        redirect: 'manual',
      });
      let text = '';
      try {
        text = await res.text();
      } catch {
        // The status alone decides.
      }
      return outcomeFromResponse(res.ok, res.status, text, res.type);
    } catch {
      return clientOutcome('client-unknown');
    }
  }

  // ── Connection callbacks ────────────────────────────────────────────────

  private handleSocketStatus(status: SocketStatus): void {
    this.setStatus(toServiceStatus(status));
    if (status === 'connecting') {
      // Ops queued for a previous socket are void: the new socket's open
      // resubscribes every PV that still has listeners. A new socket has
      // delivered no heartbeat yet.
      this.clearPending();
      this.forgetWire();
      this.forgetHeartbeat();
    }
  }

  private handleOpen(): void {
    this.openCount += 1;
    this.connection = this.openCount;
    this.resubscribeAll();
  }

  /** The socket dropped on its own (an explicit `disconnect()` never gets here). */
  private handleSocketClose(): void {
    this.clearPending();
    this.forgetWire();
    this.connection = null;
    this.forgetHeartbeat();
    this.markAllDisconnected();
  }

  private resubscribeAll(): void {
    const held = this.heldNames();
    const plain = held.filter((pvName) => this.formOf(pvName) === 'default');
    const numbers = held.filter((pvName) => this.formOf(pvName) === 'numbers');
    if (plain.length > 0) this.sendFrames('subscribe', plain, 'default');
    if (numbers.length > 0) this.sendFrames('subscribe', numbers, 'numbers');
  }

  private markAllDisconnected(): void {
    // The server re-describes every PV on the next subscribe.
    this.metas.clear();
    this.markDisconnected(this.heldNames(), this.listeners, this.snapshots);
    this.markDisconnected(this.numberListeners.keys(), this.numberListeners, this.numberSnapshots);
  }

  /** Replace each PV's snapshot of one form with a disconnected copy, and deliver it. */
  private markDisconnected(
    pvNames: Iterable<string>,
    listeners: Map<string, Set<PVListener>>,
    snapshots: Map<string, PVData>
  ): void {
    for (const pvName of pvNames) {
      const previous = snapshots.get(pvName);
      const data = disconnectedCopy(previous ?? DISCONNECTED_PV, previous?.valueKind);
      snapshots.set(pvName, data);
      this.notify(listeners, pvName, data);
    }
  }

  private isHeld(pvName: string): boolean {
    return this.listeners.has(pvName) || this.numberListeners.has(pvName);
  }

  /** Every held PV, default-form listeners' first, each once. */
  private heldNames(): string[] {
    return [...new Set([...this.listeners.keys(), ...this.numberListeners.keys()])];
  }

  /** The wire form a held PV needs: `numbers` while any listener asks for it. */
  private formOf(pvName: string): WireForm {
    return this.numberListeners.has(pvName) ? 'numbers' : 'default';
  }

  /** The socket is gone: the server holds nothing for this client any more. */
  private forgetWire(): void {
    this.sentForms.clear();
  }

  // ── Frame handling ──────────────────────────────────────────────────────

  private handleFrame(raw: SocketFrame): void {
    const frame = raw as unknown as HareServerFrame;
    switch (frame.type) {
      case 'initial':
        for (const [pvName, meta] of Object.entries(frame.meta)) {
          // Gate on listeners like applyValue does, so a stray initial for an
          // already-unsubscribed PV cannot park meta in the cache forever.
          if (this.isHeld(pvName)) {
            this.metas.set(pvName, meta);
          }
        }
        for (const [pvName, dto] of Object.entries(frame.data)) {
          this.applyValue(pvName, dto, frame.numbers?.[pvName]);
        }
        break;
      case 'diff':
        for (const [pvName, dto] of Object.entries(frame.data)) {
          this.applyValue(pvName, dto, frame.numbers?.[pvName]);
        }
        break;
      case 'error':
        if (frame.pvNames) this.applyRefusal(frame.pvNames, `${frame.code}: ${frame.message}`);
        this.reportError({ code: frame.code, message: frame.message });
        break;
      case 'heartbeat':
        this.applyHeartbeat(frame);
        break;
    }
  }

  private applyHeartbeat(frame: HareHeartbeatFrame): void {
    // Older servers omit fields; whatever is missing reads as null.
    const next: HareBackend = {
      name: frame.backend ?? null,
      label: frame.label ?? null,
      notice: frame.notice ?? null,
      binding: frame.binding ?? null,
      reachable: frame.reachable
        ? {
            state: frame.reachable.state,
            since: frame.reachable.since ?? null,
            reason: frame.reachable.reason ?? null,
          }
        : null,
      writes: frame.writes
        ? {
            state: frame.writes.state,
            reason: frame.writes.reason ?? null,
            cause: frame.writes.cause ?? null,
          }
        : null,
    };
    const prev = this.backend;
    if (!this.backendReported || !prev || !sameBackend(prev, next)) {
      this.backend = next;
      this.backendReported = true;
      this.onBackendChangeCallback?.(copyBackend(next));
    }
    this.noteHeartbeat(next.binding);
  }

  /** Record the current socket's heartbeat; drop waiting writes whose binding it changed. */
  private noteHeartbeat(binding: string | null): void {
    const connection = this.connection;
    if (connection === null) return;
    const before = this.heartbeat();
    this.heartbeatConnection = connection;
    this.heartbeatBinding = binding;
    const after = this.heartbeat();
    if (before.seen === after.seen && before.binding === after.binding) return;
    this.dropPendingWrites(
      (entry) => entry.connection === connection && entry.heartbeatBinding === binding
    );
    this.onHeartbeatCallback?.(after);
  }

  /** The current socket is gone: heartbeat unseen, every waiting write dropped. */
  private forgetHeartbeat(): void {
    const wasSeen = this.heartbeatConnection !== null;
    this.backendReported = false;
    this.heartbeatConnection = null;
    this.heartbeatBinding = null;
    this.dropPendingWrites(() => false);
    if (wasSeen) {
      this.onHeartbeatCallback?.({ seen: false, binding: null });
    }
  }

  /**
   * One frame's value of `pvName` (`data[pv]`) and its numbers form
   * (`numbers[pv]`, when the frame carries one). The marked text of a CHAR
   * array without its bytes was sent for a subscribe in the default form, so
   * the numbers listeners get nothing from it.
   */
  private applyValue(pvName: string, dto: PVValueDTO, numbersDto: PVValueDTO | undefined): void {
    if (!this.isHeld(pvName)) {
      // Stray frame for a PV nobody is listening to anymore (e.g. an
      // in-flight diff that arrived just after the last unsubscribe).
      return;
    }

    const meta = this.metas.get(pvName);
    const data = buildPVData(dto, meta, this.snapshots.get(pvName)?.valueKind);
    this.snapshots.set(pvName, data);
    this.notify(this.listeners, pvName, data);

    if (!this.numberListeners.has(pvName)) return;
    if (!numbersDto && isCharArrayText(dto)) return;
    const previousKind = this.numberSnapshots.get(pvName)?.valueKind;
    const numbersData = buildPVData(numbersDto ?? dto, meta, previousKind);
    this.numberSnapshots.set(pvName, numbersData);
    this.notify(this.numberListeners, pvName, numbersData);
  }

  /**
   * The server refused to subscribe `pvNames` and holds nothing for them, so
   * no value will come: each held one becomes a disconnected copy carrying
   * `reason` as its `error`, in every form it is held in. A name nobody holds
   * is ignored. A later value for the name (a resubscribe the server takes)
   * replaces the refusal as any value does.
   */
  private applyRefusal(pvNames: readonly string[], reason: string): void {
    for (const pvName of new Set(pvNames)) {
      if (!this.isHeld(pvName)) continue;
      this.sentForms.delete(pvName);
      for (const [listeners, snapshots] of [
        [this.listeners, this.snapshots],
        [this.numberListeners, this.numberSnapshots],
      ] as const) {
        if (!listeners.has(pvName)) continue;
        const previous = snapshots.get(pvName);
        const data: PVData = {
          ...disconnectedCopy(previous ?? DISCONNECTED_PV, previous?.valueKind),
          error: reason,
        };
        snapshots.set(pvName, data);
        this.notify(listeners, pvName, data);
      }
    }
  }

  private notify(listeners: Map<string, Set<PVListener>>, pvName: string, data: PVData): void {
    const subs = listeners.get(pvName);
    if (!subs) return;
    for (const listener of subs) {
      listener(data);
    }
  }

  // ── Outbound messages ───────────────────────────────────────────────────

  /**
   * Queue a subscribe of `pvName` in `form`: `isNew` for its first listener,
   * else a form change of a PV the server holds. One pending subscribe per PV
   * carries the latest form asked for.
   */
  private enqueueSubscribe(pvName: string, form: WireForm, isNew: boolean): void {
    const latest = this.pendingByName.get(pvName);
    if (latest?.type === 'subscribe') {
      latest.form = form;
      return;
    }
    this.pushOp({ type: 'subscribe', pvName, live: true, form, isNew });
  }

  private enqueueUnsubscribe(pvName: string): void {
    const latest = this.pendingByName.get(pvName);
    if (latest?.type === 'subscribe') {
      latest.live = false;
      this.pendingByName.delete(pvName);
      // A first subscribe is only issued when the PV had no listeners, so the
      // server does not hold it: dropping it together with this unsubscribe
      // leaves the server exactly where both frames would. A form change of a
      // held PV is replaced by the unsubscribe, never cancelled against it.
      if (latest.isNew) return;
    }
    this.pushOp({ type: 'unsubscribe', pvName, live: true, form: 'default', isNew: false });
  }

  private pushOp(op: PendingOp): void {
    this.pendingOps.push(op);
    this.pendingByName.set(op.pvName, op);
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      scheduleMicrotask(() => this.flushPending());
    }
  }

  private clearPending(): void {
    this.pendingOps = [];
    this.pendingByName.clear();
  }

  /**
   * Send the pending ops in call order, one frame per run of consecutive
   * ops of the same type and form (Hare applies frames strictly in arrival
   * order, so a run never crosses another op). A form change back to the form
   * already sent is dropped, unless the numbers listeners have no value: they
   * need the `initial` that answers the subscribe.
   */
  private flushPending(): void {
    this.flushScheduled = false;
    const ops = this.pendingOps;
    this.clearPending();
    // Not open (closed or replaced since enqueue): the reconnect's
    // resubscribeAll covers every PV that still has listeners.
    if (this.connection === null) return;

    let runType: PendingOpType | null = null;
    let runForm: WireForm = 'default';
    let run: string[] = [];
    let seen = new Set<string>();
    const emit = () => {
      if (runType && run.length > 0) this.sendFrames(runType, run, runForm);
    };
    for (const op of ops) {
      if (!op.live) continue;
      if (
        op.type === 'subscribe' &&
        !op.isNew &&
        this.sentForms.get(op.pvName) === op.form &&
        (op.form === 'default' || this.numberSnapshots.has(op.pvName))
      ) {
        continue;
      }
      if (op.type !== runType || op.form !== runForm) {
        emit();
        runType = op.type;
        runForm = op.form;
        run = [];
        seen = new Set();
      }
      if (!seen.has(op.pvName)) {
        seen.add(op.pvName);
        run.push(op.pvName);
      }
    }
    emit();
  }

  /**
   * Sent only while the socket is open (ResilientSocket.send drops it
   * otherwise). A subscribe in the numbers form carries `charArrays:
   * "numbers"`; every other message is exactly `{ type, pvNames }`.
   */
  private sendFrames(type: PendingOpType, pvNames: string[], form: WireForm): void {
    const numbers = type === 'subscribe' && form === 'numbers';
    for (let i = 0; i < pvNames.length; i += MAX_PVS_PER_FRAME) {
      const chunk = pvNames.slice(i, i + MAX_PVS_PER_FRAME);
      this.socket.send(
        numbers ? { type, pvNames: chunk, charArrays: 'numbers' } : { type, pvNames: chunk }
      );
    }
    for (const pvName of pvNames) {
      if (type === 'subscribe') {
        this.sentForms.set(pvName, form);
      } else {
        this.sentForms.delete(pvName);
      }
    }
  }

  // ── Status / error reporting ────────────────────────────────────────────

  private setStatus(status: HareConnectionStatus): void {
    if (this._status === status) return;
    this._status = status;
    this.onStatusChangeCallback?.(status);
  }

  private reportError(error: HareError): void {
    if (this.onErrorCallback) {
      this.onErrorCallback(error);
    } else {
      console.warn(`[HarePVService] ${error.code}: ${error.message}`);
    }
  }
}

// ── Value / display formatting helpers ──────────────────────────────────────

/**
 * Whether a payload is a CHAR array's text. The mark alone does not say so: a
 * server set to serve CHAR arrays as numbers marks a `waveform`.
 */
function isCharArrayText(dto: PVValueDTO): boolean {
  return dto.charArray === true && dto.valueKind === ValueKind.STRING;
}

/**
 * The `PVData` of one wire value with the PV's meta: units, precision, limits,
 * enum choices, `writable` and alarm limits from `meta`, the rest from `dto`.
 * A disconnected value becomes a disconnected copy holding the empty value of
 * `previousKind` (the kind this form last delivered), else of the DTO's kind.
 */
function buildPVData(
  dto: PVValueDTO,
  meta: PVMetaDTO | undefined,
  previousKind: ValueKind | undefined
): PVData {
  const connected = dto.connected !== false;
  // Fall back to INVALID if the server ever grows a severity we don't know.
  const severity = connected
    ? (SEVERITY_MAP[dto.severity] ?? AlarmSeverity.INVALID)
    : AlarmSeverity.DISCONNECTED;

  const fresh: PVData = {
    value: toPVDataValue(dto.value),
    displayValue: formatDisplayValue(dto, meta),
    severity,
    connected,
    timestamp: Math.floor(dto.tsNs / 1e6),
    units: meta?.units ?? '',
    precision: meta?.precision ?? 0,
    lowerLimit: meta?.displayLow ?? 0,
    upperLimit: meta?.displayHigh ?? 0,
    enumChoices: meta?.enumChoices ?? undefined,
    writable: meta?.writable ?? null,
    alarmLimits: meta
      ? {
          lowAlarm: meta.alarmLow ?? null,
          lowWarning: meta.warningLow ?? null,
          highWarning: meta.warningHigh ?? null,
          highAlarm: meta.alarmHigh ?? null,
        }
      : null,
    valueKind: dto.valueKind,
  };
  if (dto.error != null) {
    fresh.error = dto.error;
  }
  if (dto.charArray === true && !isCharArrayText(dto)) {
    fresh.charArray = true;
  }
  return connected ? fresh : disconnectedCopy(fresh, previousKind ?? dto.valueKind);
}

/**
 * A disconnected copy of `base`: `connected: false`, DISCONNECTED severity,
 * `displayValue` `''` and the empty value of `kind` (waveform `[]`, string
 * `''`, table with no labels or columns, anything else `0`). The last value is
 * never carried over, nor are `enumChoices`: an enum's empty value `0` would
 * otherwise read as its first state. Nor is `writable`: a disconnected channel
 * reports no write access. Nor are `alarmLimits`: a disconnected channel
 * states no limits. `kind` becomes the copy's `valueKind`;
 * when it is undefined the copy has no `valueKind` key at all ("unknown").
 * Other fields (units, limits, timestamp …) come from `base`.
 */
function disconnectedCopy(base: PVData, kind: ValueKind | undefined): PVData {
  const copy: PVData = {
    ...base,
    value: emptyValueOf(kind),
    displayValue: '',
    connected: false,
    severity: AlarmSeverity.DISCONNECTED,
  };
  delete copy.enumChoices;
  delete copy.writable;
  delete copy.alarmLimits;
  if (kind === undefined) {
    delete copy.valueKind;
  } else {
    copy.valueKind = kind;
  }
  return copy;
}

function emptyValueOf(kind: ValueKind | undefined): PVData['value'] {
  switch (kind) {
    case ValueKind.WAVEFORM:
      return [];
    case ValueKind.STRING:
      return '';
    case ValueKind.TABLE:
      return { labels: [], columns: [] };
    default:
      return 0;
  }
}

function toPVDataValue(value: PVValueDTO['value']): PVData['value'] {
  if (value === null) return 0;
  return value as PVData['value'];
}

function isTableValue(
  value: PVValueDTO['value']
): value is { labels: string[]; columns: unknown[][] } {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'labels' in value &&
    'columns' in value
  );
}

function formatDisplayValue(dto: PVValueDTO, meta: PVMetaDTO | undefined): string {
  const { value } = dto;

  // connected:false frames never get here: applyValue makes a disconnected copy.
  if (value === null) {
    return '---';
  }

  if (dto.valueKind === ValueKind.ENUM && typeof value === 'number') {
    const label = meta?.enumChoices?.[value];
    if (label !== undefined) {
      return label;
    }
  }

  if (typeof value === 'number') {
    const formatted = meta?.precision != null ? value.toFixed(meta.precision) : String(value);
    return meta?.units ? `${formatted} ${meta.units}` : formatted;
  }

  if (typeof value === 'boolean' || typeof value === 'string') {
    return String(value);
  }

  if (Array.isArray(value)) {
    return `waveform[${value.length}]`;
  }

  if (isTableValue(value)) {
    const rowCount = value.columns[0]?.length ?? 0;
    return `table[${rowCount}x${value.labels.length}]`;
  }

  return String(value);
}

/** A copy whose `reachable` and `writes` objects the caller cannot use to mutate service state. */
function copyBackend(backend: HareBackend): HareBackend {
  return {
    ...backend,
    reachable: backend.reachable ? { ...backend.reachable } : null,
    writes: backend.writes ? { ...backend.writes } : null,
  };
}

function sameBackend(a: HareBackend, b: HareBackend): boolean {
  return (
    a.name === b.name &&
    a.label === b.label &&
    a.notice === b.notice &&
    a.binding === b.binding &&
    sameReachable(a.reachable, b.reachable) &&
    sameWrites(a.writes, b.writes)
  );
}

function sameReachable(a: HareReachable | null, b: HareReachable | null): boolean {
  if (a === null || b === null) return a === b;
  return a.state === b.state && a.since === b.since && a.reason === b.reason;
}

function sameWrites(a: HareWrites | null, b: HareWrites | null): boolean {
  if (a === null || b === null) return a === b;
  return a.state === b.state && a.reason === b.reason && a.cause === b.cause;
}
