import type { AlarmSeverity } from '../alarm.js';
import type {
  HareHeartbeatState,
  PVWriteValue,
  SubmitOptions,
  TableValue,
  ValueKind,
  WriteOutcome,
} from '../hare/types.js';

// ── PV Data Types ───────────────────────────────────────────────────────────

export interface PVData {
  // Waveform PVs arrive as arrays (number[] / string[]); NTTable PVs arrive as
  // a TableValue.
  value: number | string | boolean | number[] | string[] | TableValue;
  displayValue: string;
  severity: AlarmSeverity;
  connected: boolean;
  timestamp: number;
  units: string;
  precision: number;
  lowerLimit: number;
  upperLimit: number;
  /**
   * Enum state labels (mbbo/bo choices) when the PV is enum-kind; undefined
   * otherwise, and on `HarePVService`'s disconnected copies.
   */
  enumChoices?: string[];
  /**
   * Whether this client may write the PV, as Hare's meta reports it; `null`
   * when the source cannot tell. Undefined on other services, and on
   * `HarePVService`'s disconnected copies.
   */
  writable?: boolean | null;
  /**
   * The channel's alarm and warning limits (EPICS LOLO, LOW, HIGH, HIHI), as
   * Hare's meta reports them; a limit the source does not give is `null`, and
   * the whole field is `null` when Hare has no meta for the PV. Mock services
   * may state it; other services leave it undefined, as do `HarePVService`'s
   * disconnected copies.
   */
  alarmLimits?: PVAlarmLimits | null;
  /**
   * The value's kind as last reported by the source (a Hare diff/initial, or
   * the type a local/mock service stored). `HarePVService`'s disconnected
   * copies keep the previous snapshot's kind, else the kind of the frame that
   * reported the disconnect, and hold the empty value of that kind (waveform
   * `[]`, string `''`, table with no labels or columns, anything else `0`).
   * `LocalPVService.clear()` instead keeps each local's last value and kind,
   * marked disconnected. Absent when no kind is known — `DISCONNECTED_PV`
   * itself never carries one — so a missing kind is "unknown", never an
   * implied `'scalar'`.
   */
  valueKind?: ValueKind;
  /**
   * The source's error for the channel's latest sample (Hare's per-update
   * `error`), e.g. why a read failed or a channel could not be found. Absent
   * when the source reports none; a later sample without an error clears it.
   * `HarePVService`'s disconnected copies keep the error of the frame that
   * reported the disconnect. Other services leave it undefined.
   */
  error?: string;
  /**
   * True when `value` is a Channel Access CHAR array's bytes, delivered in the
   * numbers form (`SubscribeOptions.charArrays`). Absent otherwise.
   */
  charArray?: true;
}

/**
 * How a subscriber wants a channel's value delivered.
 *
 * `charArrays: 'numbers'` asks for a Channel Access CHAR array as its bytes
 * (0-255, `valueKind` `waveform`, `charArray: true`) instead of the text the
 * default form carries. A channel that is not a CHAR array, or a server
 * without the option, delivers the same value in both forms. Services other
 * than `HarePVService` accept the options and ignore them.
 */
export interface SubscribeOptions {
  charArrays?: 'numbers';
}

/** A channel's alarm and warning limits; each is `null` when not given. */
export interface PVAlarmLimits {
  /** LOLO: at or below it the value is in major alarm. */
  lowAlarm: number | null;
  /** LOW: at or below it the value is in minor alarm (warning). */
  lowWarning: number | null;
  /** HIGH: at or above it the value is in minor alarm (warning). */
  highWarning: number | null;
  /** HIHI: at or above it the value is in major alarm. */
  highAlarm: number | null;
}

export type PVListener = (data: PVData) => void;

// ── PV Service Interface ────────────────────────────────────────────────────

export interface PVService {
  subscribe(pvName: string, listener: PVListener, options?: SubscribeOptions): () => void;
  put(pvName: string, value: number | string | boolean): void;
  /**
   * Write one value and resolve its write outcome; never rejects. The checked
   * path for writes a person makes from a screen (see `HarePVService.submit()`).
   * Optional: a service without it has no checked writes. `LocalPVService`
   * and `MockPVService` apply the value in memory and resolve at once.
   */
  submit?(pvName: string, value: PVWriteValue, options?: SubmitOptions): Promise<WriteOutcome>;
  /**
   * Heartbeat state of the service's control-target link (see
   * `HarePVService.heartbeat()`). Only a service with a control target has one.
   */
  heartbeat?(): HareHeartbeatState;
  /** The latest data in the form `options` asks for; undefined when there is none yet. */
  getSnapshot(pvName: string, options?: SubscribeOptions): PVData | undefined;
  connect(): void;
  disconnect(): void;
  readonly isConnected: boolean;
}

export const DISCONNECTED_PV: PVData = {
  value: 0,
  displayValue: '---',
  severity: 4, // DISCONNECTED
  connected: false,
  timestamp: 0,
  units: '',
  precision: 0,
  lowerLimit: 0,
  upperLimit: 0,
};
