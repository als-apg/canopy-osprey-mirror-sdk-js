import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import vectorFile from '../../test-vectors/hare-char-arrays.json' with { type: 'json' };
import { createFakeWebSocketFactory } from '../testing/fakeWebSocket.js';
import { HarePVService } from './HarePVService.js';
import { LocalPVService } from '../pv/LocalPVService.js';
import { MockPVService } from '../pv/MockPVService.js';
import { RoutedPVService } from '../pv/RoutedPVService.js';
import type { PVData, PVService, SubscribeOptions } from '../pv/PVService.js';
import type { HareDiffFrame, HareInitialFrame, HareSubscribeMessage } from './types.js';

// canopy's recorded frames for CA CHAR arrays (see test-vectors/README.md):
// CHAR:TEXT has an embedded NUL, CHAR:LONG is cut at the server's
// max_array_elements, WAVE:NUM is a numeric waveform.
const vectors = vectorFile as unknown as {
  subscribe: { numbers: HareSubscribeMessage; default: HareSubscribeMessage };
  defaultClient: { initial: HareInitialFrame; diff: HareDiffFrame; secondDiff: HareDiffFrame };
  numbersClient: {
    initial: HareInitialFrame;
    diff: HareDiffFrame;
    downgradeInitial: HareInitialFrame;
    downgradeDiff: HareDiffFrame;
  };
};

/** The frame as a server without the `charArrays` option sends it: no mark. */
function unmarked<T extends HareInitialFrame | HareDiffFrame>(frame: T): T {
  const copy = JSON.parse(JSON.stringify(frame)) as T;
  for (const dto of Object.values(copy.data)) delete dto.charArray;
  return copy;
}

const BASE_URL = 'ws://host/hare/v1/ws/pvs';
const PVS = ['CHAR:TEXT', 'CHAR:LONG', 'WAVE:NUM'];
const NUMBERS: SubscribeOptions = { charArrays: 'numbers' };

type Listener = ReturnType<typeof vi.fn<(data: PVData) => void>>;

function last(listener: Listener): PVData {
  return listener.mock.calls[listener.mock.calls.length - 1]![0];
}

async function flushSends(): Promise<void> {
  await Promise.resolve();
}

/** A service over an open fake socket. */
function openService() {
  const { factory, instances } = createFakeWebSocketFactory();
  const service = new HarePVService({
    url: BASE_URL,
    webSocketFactory: factory,
    reconnectDelaysMs: [1000],
  });
  service.connect();
  const socket = instances[0]!;
  socket.open();
  return { service, socket, instances };
}

/** One listener per PV in `PVS`, in the given form; returns them by PV and their unsubscribers. */
function listenAll(service: HarePVService, options?: SubscribeOptions) {
  const listeners: Record<string, Listener> = {};
  const unsubscribes: Array<() => void> = [];
  for (const pv of PVS) {
    const listener = vi.fn<(data: PVData) => void>();
    listeners[pv] = listener;
    unsubscribes.push(
      options ? service.subscribe(pv, listener, options) : service.subscribe(pv, listener)
    );
  }
  return { listeners, unsubscribeAll: () => unsubscribes.forEach((u) => u()) };
}

describe('HarePVService: CHAR arrays as numbers (canopy vectors)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends exactly the default subscribe when no listener asks for numbers', async () => {
    const { service, socket } = openService();
    const { listeners } = listenAll(service);
    await flushSends();

    expect(socket.parsedSent()).toEqual([vectors.subscribe.default]);
    expect(socket.parsedSent()[0]).not.toHaveProperty('charArrays');

    socket.message(vectors.defaultClient.initial);
    expect(last(listeners['CHAR:TEXT']!).value).toBe('hi');
    // `PVData.charArray` says the value is the bytes, so text does not have it.
    expect(last(listeners['CHAR:TEXT']!)).not.toHaveProperty('charArray');
    expect(service.getSnapshot('CHAR:TEXT', NUMBERS)).toBeUndefined();
  });

  it('sends the numbers subscribe and gives a numbers listener the bytes', async () => {
    const { service, socket } = openService();
    const { listeners } = listenAll(service, NUMBERS);
    await flushSends();

    expect(socket.parsedSent()).toEqual([vectors.subscribe.numbers]);

    socket.message(vectors.numbersClient.initial);
    const text = last(listeners['CHAR:TEXT']!);
    expect(text.value).toEqual([104, 105, 0, 120, 121, 0, 0, 0]);
    expect(text.valueKind).toBe('waveform');
    expect(text.charArray).toBe(true);
    expect(text.writable).toBe(true);
    expect(text).not.toHaveProperty('error');

    const long = last(listeners['CHAR:LONG']!);
    expect(long.value).toEqual([65, 66, 67, 0, 200, 255, 70, 71]);
    expect(long.error).toBe('array truncated to 8 of 9 elements');
    expect(long.severity).toBe(1);

    // Not a CHAR array: the numbers form is the value as served.
    const wave = last(listeners['WAVE:NUM']!);
    expect(wave.value).toEqual([1.5, 2.5, 3.5]);
    expect(wave).not.toHaveProperty('charArray');

    socket.message(vectors.numbersClient.diff);
    expect(last(listeners['CHAR:TEXT']!).value).toEqual([111, 107, 0, 33, 0, 0, 0, 0]);
    expect(service.getSnapshot('CHAR:TEXT', NUMBERS)?.value).toEqual([111, 107, 0, 33, 0, 0, 0, 0]);
    expect(last(listeners['WAVE:NUM']!).value).toEqual([4, 5, 6]);
  });

  it('gives a text listener and a numbers listener on one CHAR channel each its form', async () => {
    const { service, socket } = openService();
    const text = vi.fn<(data: PVData) => void>();
    const numbers = vi.fn<(data: PVData) => void>();
    service.subscribe('CHAR:TEXT', text);
    service.subscribe('CHAR:TEXT', numbers, NUMBERS);
    await flushSends();

    // One wire subscription, in the numbers form.
    expect(socket.parsedSent()).toEqual([
      { type: 'subscribe', pvNames: ['CHAR:TEXT'], charArrays: 'numbers' },
    ]);

    socket.message(vectors.numbersClient.initial);
    expect(last(text).value).toBe('hi');
    expect(last(text).valueKind).toBe('string');
    expect(last(numbers).value).toEqual([104, 105, 0, 120, 121, 0, 0, 0]);
    expect(service.getSnapshot('CHAR:TEXT')?.value).toBe('hi');

    socket.message(vectors.numbersClient.diff);
    expect(last(text).value).toBe('ok');
    expect(last(numbers).value).toEqual([111, 107, 0, 33, 0, 0, 0, 0]);
  });

  it('sends one default-form subscribe when the last numbers listener leaves', async () => {
    const { service, socket } = openService();
    const text = listenAll(service);
    const numbers = listenAll(service, NUMBERS);
    await flushSends();
    socket.message(vectors.numbersClient.initial);
    socket.message(vectors.numbersClient.diff);
    socket.sent.length = 0;

    numbers.unsubscribeAll();
    await flushSends();

    expect(socket.parsedSent()).toEqual([vectors.subscribe.default]);

    socket.message(vectors.numbersClient.downgradeInitial);
    socket.message(vectors.numbersClient.downgradeDiff);
    expect(last(text.listeners['CHAR:TEXT']!).value).toBe('a');
  });

  it('never leaves an earlier byte array standing after a downgrade and a text diff', async () => {
    const { service, socket } = openService();
    listenAll(service);
    const numbers = listenAll(service, NUMBERS);
    await flushSends();
    socket.message(vectors.numbersClient.initial);
    socket.message(vectors.numbersClient.diff);
    numbers.unsubscribeAll();
    await flushSends();
    socket.message(vectors.numbersClient.downgradeInitial);
    socket.message(vectors.numbersClient.downgradeDiff);

    expect(service.getSnapshot('CHAR:TEXT', NUMBERS)?.value).not.toEqual([
      111, 107, 0, 33, 0, 0, 0, 0,
    ]);

    // A new numbers listener sees no bytes before the upgraded initial.
    const again = vi.fn<(data: PVData) => void>();
    service.subscribe('CHAR:TEXT', again, NUMBERS);
    expect(again).not.toHaveBeenCalled();
    socket.message(vectors.defaultClient.secondDiff);
    expect(again).not.toHaveBeenCalled();
    expect(service.getSnapshot('CHAR:TEXT', NUMBERS)).toBeUndefined();
  });

  it('re-sends the numbers form on reconnect', async () => {
    const { service, socket, instances } = openService();
    const text = vi.fn<(data: PVData) => void>();
    const numbers = vi.fn<(data: PVData) => void>();
    service.subscribe('CHAR:TEXT', numbers, NUMBERS);
    service.subscribe('WAVE:NUM', text);
    await flushSends();
    socket.message(vectors.numbersClient.initial);

    socket.close(1006);
    // A dropped link gives the numbers listener an empty array, not text.
    expect(last(numbers).connected).toBe(false);
    expect(last(numbers).value).toEqual([]);

    vi.advanceTimersByTime(1000);
    const socket2 = instances[1]!;
    socket2.open();

    expect(socket2.parsedSent()).toEqual([
      { type: 'subscribe', pvNames: ['WAVE:NUM'] },
      { type: 'subscribe', pvNames: ['CHAR:TEXT'], charArrays: 'numbers' },
    ]);

    socket2.message(vectors.numbersClient.initial);
    expect(last(numbers).value).toEqual([104, 105, 0, 120, 121, 0, 0, 0]);
  });

  it('gives a numbers listener the served value from a server without the option', async () => {
    const { service, socket } = openService();
    const { listeners } = listenAll(service, NUMBERS);
    await flushSends();

    socket.message(unmarked(vectors.defaultClient.initial));
    expect(last(listeners['CHAR:TEXT']!).value).toBe('hi');
    expect(last(listeners['CHAR:TEXT']!)).not.toHaveProperty('charArray');

    socket.message(unmarked(vectors.defaultClient.diff));
    expect(last(listeners['CHAR:LONG']!).value).toBe('ZYXWVUTSR');
    expect(service.getSnapshot('CHAR:LONG', NUMBERS)?.value).toBe('ZYXWVUTSR');
  });

  it('builds the numbers form with the served meta: writable false and precision 3', async () => {
    const { service, socket } = openService();
    const numbers = vi.fn<(data: PVData) => void>();
    service.subscribe('CHAR:TEXT', numbers, NUMBERS);
    await flushSends();

    const initial: HareInitialFrame = JSON.parse(JSON.stringify(vectors.numbersClient.initial));
    initial.meta['CHAR:TEXT'] = { ...initial.meta['CHAR:TEXT']!, writable: false, precision: 3 };
    socket.message(initial);

    const data = last(numbers);
    expect(data.writable).toBe(false);
    expect(data.precision).toBe(3);
    expect(data.charArray).toBe(true);
    expect(data.value).toEqual([104, 105, 0, 120, 121, 0, 0, 0]);
    expect(service.getSnapshot('CHAR:TEXT')?.writable).toBe(false);
  });
});

describe('HarePVService: form changes in one tick', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends an unsubscribe for an upgrade followed by the last listener leaving', async () => {
    const { service, socket } = openService();
    const unsubText = service.subscribe('CHAR:TEXT', vi.fn());
    await flushSends();
    socket.message(vectors.defaultClient.initial);
    socket.sent.length = 0;

    const unsubNumbers = service.subscribe('CHAR:TEXT', vi.fn(), NUMBERS);
    unsubNumbers();
    unsubText();
    await flushSends();

    expect(socket.parsedSent()).toEqual([{ type: 'unsubscribe', pvNames: ['CHAR:TEXT'] }]);
  });

  it('sends one numbers subscribe for a new subscribe followed by an upgrade', async () => {
    const { service, socket } = openService();
    service.subscribe('CHAR:TEXT', vi.fn());
    service.subscribe('CHAR:TEXT', vi.fn(), NUMBERS);
    await flushSends();

    expect(socket.parsedSent()).toEqual([
      { type: 'subscribe', pvNames: ['CHAR:TEXT'], charArrays: 'numbers' },
    ]);
  });

  it('sends nothing for a new subscribe cancelled in the same tick', async () => {
    const { service, socket } = openService();
    const unsub = service.subscribe('CHAR:TEXT', vi.fn(), NUMBERS);
    unsub();
    await flushSends();

    expect(socket.parsedSent()).toEqual([]);
  });

  it('sends nothing for an upgrade and a downgrade in the same tick', async () => {
    const { service, socket } = openService();
    service.subscribe('CHAR:TEXT', vi.fn());
    await flushSends();
    socket.sent.length = 0;

    service.subscribe('CHAR:TEXT', vi.fn(), NUMBERS)();
    await flushSends();

    expect(socket.parsedSent()).toEqual([]);
  });

  it('upgrades a held PV with one numbers subscribe and no bytes until its initial', async () => {
    const { service, socket } = openService();
    service.subscribe('CHAR:TEXT', vi.fn());
    await flushSends();
    socket.message(vectors.defaultClient.initial);
    socket.sent.length = 0;

    const numbers = vi.fn<(data: PVData) => void>();
    service.subscribe('CHAR:TEXT', numbers, NUMBERS);
    await flushSends();
    expect(socket.parsedSent()).toEqual([
      { type: 'subscribe', pvNames: ['CHAR:TEXT'], charArrays: 'numbers' },
    ]);

    // A diff the server sent before it took the numbers form: no bytes, no text.
    socket.message(vectors.defaultClient.secondDiff);
    expect(numbers).not.toHaveBeenCalled();

    socket.message(vectors.numbersClient.initial);
    expect(last(numbers).value).toEqual([104, 105, 0, 120, 121, 0, 0, 0]);
  });

  it('asks again for the value when one numbers listener replaces another beside a text listener', async () => {
    const { service, socket } = openService();
    service.subscribe('CHAR:TEXT', vi.fn());
    const unsubscribe = service.subscribe('CHAR:TEXT', vi.fn(), NUMBERS);
    await flushSends();
    socket.message(vectors.numbersClient.initial);
    socket.sent.length = 0;

    unsubscribe();
    const numbers = vi.fn<(data: PVData) => void>();
    service.subscribe('CHAR:TEXT', numbers, NUMBERS);
    await flushSends();
    expect(numbers).not.toHaveBeenCalled();
    expect(socket.parsedSent()).toContainEqual({
      type: 'subscribe',
      pvNames: ['CHAR:TEXT'],
      charArrays: 'numbers',
    });

    socket.message(vectors.numbersClient.initial);
    expect(last(numbers).value).toEqual([104, 105, 0, 120, 121, 0, 0, 0]);
  });
});

describe('HarePVService: frames in flight across a form change', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives a numbers listener no text sent for an earlier, dropped subscribe', async () => {
    const { service, socket } = openService();
    const unsubscribe = service.subscribe('CHAR:TEXT', vi.fn());
    await flushSends();
    unsubscribe();
    await flushSends();
    const numbers = vi.fn<(data: PVData) => void>();
    service.subscribe('CHAR:TEXT', numbers, NUMBERS);
    await flushSends();

    // The answer to the first subscribe, sent before the server read the other two messages.
    socket.message(vectors.defaultClient.initial);
    expect(numbers).not.toHaveBeenCalled();

    socket.message(vectors.numbersClient.initial);
    expect(numbers).toHaveBeenCalledTimes(1);
    expect(last(numbers).value).toEqual([104, 105, 0, 120, 121, 0, 0, 0]);
  });

  // The server answers a subscribe at once with what it has, and sends another
  // `initial` when the channel's metadata has arrived.
  it('gives a numbers listener no text when two initials answer an earlier subscribe', async () => {
    const { service, socket } = openService();
    service.subscribe('CHAR:TEXT', vi.fn());
    await flushSends();
    const numbers = vi.fn<(data: PVData) => void>();
    service.subscribe('CHAR:TEXT', numbers, NUMBERS);
    await flushSends();

    socket.message({ ...vectors.defaultClient.initial, meta: {} });
    socket.message(vectors.defaultClient.initial);
    expect(numbers).not.toHaveBeenCalled();
    expect(service.getSnapshot('CHAR:TEXT', NUMBERS)).toBeUndefined();

    socket.message(vectors.numbersClient.initial);
    expect(numbers).toHaveBeenCalledTimes(1);
    expect(last(numbers).value).toEqual([104, 105, 0, 120, 121, 0, 0, 0]);
  });

  it('gives a numbers listener the text of a string channel at once', async () => {
    const { service, socket } = openService();
    const numbers = vi.fn<(data: PVData) => void>();
    service.subscribe('STRING:PV', numbers, NUMBERS);
    await flushSends();

    // A new channel's first value comes as a diff.
    const dto = unmarked(vectors.defaultClient.diff).data['CHAR:TEXT']!;
    const data = { 'STRING:PV': { ...dto, pv: 'STRING:PV' } };
    socket.message({ ...vectors.defaultClient.diff, data, count: 1 });
    expect(numbers).toHaveBeenCalledTimes(1);
    expect(last(numbers).value).toBe('ok');
    expect(service.getSnapshot('STRING:PV', NUMBERS)?.value).toBe('ok');
  });

  it('gives a numbers listener the disconnect of a CHAR array', async () => {
    const { service, socket } = openService();
    const numbers = vi.fn<(data: PVData) => void>();
    service.subscribe('CHAR:TEXT', numbers, NUMBERS);
    await flushSends();
    socket.message(vectors.numbersClient.initial);

    // A disconnected channel has no value, so nothing is marked.
    const dto = unmarked(vectors.defaultClient.diff).data['CHAR:TEXT']!;
    const data = { 'CHAR:TEXT': { ...dto, value: null, valueKind: 'scalar', connected: false } };
    socket.message({ ...vectors.defaultClient.diff, data, count: 1 });
    expect(last(numbers).connected).toBe(false);
    expect(last(numbers).value).toEqual([]);
  });

  // A server set to serve CHAR arrays as numbers has the bytes in `data` too.
  it('gives every listener the bytes when the server serves no text', async () => {
    const { service, socket } = openService();
    const plain = vi.fn<(data: PVData) => void>();
    const numbers = vi.fn<(data: PVData) => void>();
    service.subscribe('CHAR:TEXT', plain);
    service.subscribe('CHAR:TEXT', numbers, NUMBERS);
    await flushSends();

    const data = { 'CHAR:TEXT': vectors.numbersClient.initial.numbers!['CHAR:TEXT']! };
    socket.message({ ...vectors.defaultClient.diff, data, count: 1 });
    for (const listener of [plain, numbers]) {
      expect(last(listener).value).toEqual([104, 105, 0, 120, 121, 0, 0, 0]);
      expect(last(listener).charArray).toBe(true);
    }
  });

  it('sends no ping of its own for a numbers subscribe', async () => {
    const { service, socket } = openService();
    listenAll(service, NUMBERS);
    await flushSends();
    vi.advanceTimersByTime(14999);
    expect(socket.parsedSent()).toEqual([vectors.subscribe.numbers]);
  });
});

describe('SubscribeOptions on the other services', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('RoutedPVService passes the options on subscribe and getSnapshot', async () => {
    const { service: hare, socket } = openService();
    const routed = new RoutedPVService({ 'loc://': new LocalPVService() }, hare);
    const numbers = vi.fn<(data: PVData) => void>();
    routed.subscribe('CHAR:TEXT', numbers, NUMBERS);
    await flushSends();

    expect(socket.parsedSent()).toEqual([
      { type: 'subscribe', pvNames: ['CHAR:TEXT'], charArrays: 'numbers' },
    ]);
    socket.message(vectors.numbersClient.initial);
    expect(routed.getSnapshot('CHAR:TEXT', NUMBERS)?.value).toEqual([
      104, 105, 0, 120, 121, 0, 0, 0,
    ]);
    expect(routed.getSnapshot('CHAR:TEXT')?.value).toBe('hi');
  });

  it('LocalPVService and MockPVService accept the options and ignore them', () => {
    const local: PVService = new LocalPVService();
    const plain = vi.fn<(data: PVData) => void>();
    const numbers = vi.fn<(data: PVData) => void>();
    local.subscribe('loc://x?type=int&init=5', plain);
    local.subscribe('loc://x', numbers, NUMBERS);
    expect(last(numbers)).toEqual(last(plain));
    expect(local.getSnapshot('loc://x', NUMBERS)).toEqual(local.getSnapshot('loc://x'));

    const mockService = new MockPVService();
    const mock: PVService = mockService;
    mock.connect();
    const mocked = vi.fn<(data: PVData) => void>();
    mock.subscribe('TEMP:BLDG:1', mocked, NUMBERS);
    expect(mocked).toHaveBeenCalled();
    expect(mock.getSnapshot('TEMP:BLDG:1', NUMBERS)).toEqual(mock.getSnapshot('TEMP:BLDG:1'));
    mockService.disconnect();
  });
});
