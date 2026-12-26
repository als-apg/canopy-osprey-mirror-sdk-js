import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeWebSocketFactory } from '../testing/fakeWebSocket.js';
import { HarePVService } from './HarePVService.js';
import type { PVData } from '../pv/PVService.js';
import { AlarmSeverity } from '../alarm.js';
import type { HareDiffFrame, HareErrorFrame, HareInitialFrame, PVValueDTO } from './types.js';

const BASE_URL = 'ws://host/hare/v1/ws/pvs';

type Listener = ReturnType<typeof vi.fn<(data: PVData) => void>>;

function last(listener: Listener): PVData {
  return listener.mock.calls[listener.mock.calls.length - 1]![0];
}

function makeValue(overrides: Partial<PVValueDTO> = {}): PVValueDTO {
  return {
    pv: 'PV1',
    value: 0,
    valueKind: 'scalar',
    severity: 'NO_ALARM',
    tsNs: 0,
    connected: true,
    error: null,
    ...overrides,
  };
}

function initialFrame(value: PVValueDTO): HareInitialFrame {
  return { type: 'initial', data: { PV1: value }, meta: {}, count: 1 };
}

function diffFrame(value: PVValueDTO): HareDiffFrame {
  return { type: 'diff', data: { PV1: value }, count: 1, timestamp: 0 };
}

/** A service with one listener on PV1, over an open fake socket. */
function subscribed() {
  const { factory, instances } = createFakeWebSocketFactory();
  const service = new HarePVService({ url: BASE_URL, webSocketFactory: factory });
  service.connect();
  const socket = instances[0]!;
  const listener = vi.fn<(data: PVData) => void>();
  service.subscribe('PV1', listener);
  socket.open();
  listener.mockClear();
  return { service, socket, listener };
}

describe('HarePVService: PVData.error', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("carries the DTO's error into PVData.error", () => {
    const { service, socket, listener } = subscribed();

    socket.message(initialFrame(makeValue({ error: 'put timed out' })));

    expect(last(listener).error).toBe('put timed out');
    expect(service.getSnapshot('PV1')?.error).toBe('put timed out');
  });

  it('leaves PVData.error absent when the DTO has no error', () => {
    const { socket, listener } = subscribed();

    socket.message(initialFrame(makeValue({ error: null })));

    expect(last(listener)).not.toHaveProperty('error');
  });

  it('drops an earlier error once a later frame reports none', () => {
    const { socket, listener } = subscribed();

    socket.message(initialFrame(makeValue({ error: 'bad read' })));
    expect(last(listener).error).toBe('bad read');

    socket.message(diffFrame(makeValue({ value: 1, error: null })));
    expect(last(listener)).not.toHaveProperty('error');
  });

  it('keeps the error a disconnect frame reports', () => {
    const { socket, listener } = subscribed();

    socket.message(initialFrame(makeValue({ connected: false, error: 'channel not found' })));

    expect(last(listener).connected).toBe(false);
    expect(last(listener).error).toBe('channel not found');
  });
});

// Hare drops the names it refuses from a subscribe (an unknown protocol prefix,
// a malformed name) and says so in one error frame that names them; the rest
// of the batch subscribes. The server never answers a refused name, so its
// subscribers are told at once: disconnected, with the reason.
describe('HarePVService: a refusal that names PVs', () => {
  const REFUSAL: HareErrorFrame = {
    type: 'error',
    code: 'invalid_pv_name',
    message: 'rejected 1 invalid PV name(s)',
    pvNames: ['bsread://CH'],
  };
  const REASON = 'invalid_pv_name: rejected 1 invalid PV name(s)';

  /** A service holding `names` (and `numbers` in the numbers form) over an open fake socket. */
  function holding(names: string[], numbers: string[] = []) {
    const { factory, instances } = createFakeWebSocketFactory();
    const onError = vi.fn();
    const service = new HarePVService({ url: BASE_URL, webSocketFactory: factory, onError });
    service.connect();
    const socket = instances[0]!;
    const listeners = new Map<string, Listener>();
    for (const name of names) {
      const listener = vi.fn<(data: PVData) => void>();
      service.subscribe(name, listener);
      listeners.set(name, listener);
    }
    const numberListeners = new Map<string, Listener>();
    for (const name of numbers) {
      const listener = vi.fn<(data: PVData) => void>();
      service.subscribe(name, listener, { charArrays: 'numbers' });
      numberListeners.set(name, listener);
    }
    socket.open();
    return { service, socket, onError, listeners, numberListeners };
  }

  it('tells the subscribers of a refused name: disconnected, with the reason', () => {
    const { service, socket, onError, listeners } = holding(['bsread://CH']);

    socket.message(REFUSAL);

    const data = last(listeners.get('bsread://CH')!);
    expect(data).toMatchObject({
      connected: false,
      severity: AlarmSeverity.DISCONNECTED,
      displayValue: '',
      error: REASON,
    });
    expect(service.getSnapshot('bsread://CH')).toEqual(data);
    // The service's onError gets the frame too, once.
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith({
      code: 'invalid_pv_name',
      message: 'rejected 1 invalid PV name(s)',
    });
  });

  it('leaves the accepted names of the same batch alone', () => {
    const { socket, listeners } = holding(['GOOD:PV', 'bsread://CH']);
    listeners.get('GOOD:PV')!.mockClear();

    socket.message(REFUSAL);

    expect(listeners.get('GOOD:PV')).not.toHaveBeenCalled();
  });

  it('an error frame without pvNames is assigned to no channel', () => {
    const { service, socket, onError, listeners } = holding(['GOOD:PV', 'bsread://CH']);
    for (const listener of listeners.values()) listener.mockClear();

    socket.message({ type: 'error', code: 'bad_request', message: 'malformed frame' });

    for (const listener of listeners.values()) expect(listener).not.toHaveBeenCalled();
    expect(service.getSnapshot('bsread://CH')).toBeUndefined();
    expect(onError).toHaveBeenCalledWith({ code: 'bad_request', message: 'malformed frame' });
  });

  it('ignores a refused name nobody holds', () => {
    const { service, socket, listeners } = holding(['GOOD:PV']);
    listeners.get('GOOD:PV')!.mockClear();

    socket.message({ ...REFUSAL, pvNames: ['bsread://OTHER'] });

    expect(listeners.get('GOOD:PV')).not.toHaveBeenCalled();
    expect(service.getSnapshot('bsread://OTHER')).toBeUndefined();
  });

  it('a later subscriber to the refused name starts from the refusal', () => {
    const { service, socket } = holding(['bsread://CH']);
    socket.message(REFUSAL);

    const later = vi.fn<(data: PVData) => void>();
    service.subscribe('bsread://CH', later);

    expect(later).toHaveBeenCalledWith(
      expect.objectContaining({ connected: false, error: REASON })
    );
  });

  it('reaches a subscriber in the numbers form too', () => {
    const { socket, numberListeners } = holding([], ['bsread://CH']);

    socket.message(REFUSAL);

    expect(last(numberListeners.get('bsread://CH')!)).toMatchObject({
      connected: false,
      severity: AlarmSeverity.DISCONNECTED,
      error: REASON,
    });
  });

  it('a later value for the name (the server took it after all) replaces the refusal', () => {
    const { socket, listeners } = holding(['bsread://CH']);
    socket.message(REFUSAL);

    socket.message({
      type: 'initial',
      data: { 'bsread://CH': makeValue({ pv: 'bsread://CH', value: 3 }) },
      meta: {},
      count: 1,
    });

    const data = last(listeners.get('bsread://CH')!);
    expect(data).toMatchObject({ connected: true, value: 3 });
    expect(data).not.toHaveProperty('error');
  });
});
