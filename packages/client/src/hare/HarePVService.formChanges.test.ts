import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeWebSocketFactory } from '../testing/fakeWebSocket.js';
import type { FakeWebSocket } from '../testing/fakeWebSocket.js';
import type { PVData } from '../pv/PVService.js';
import { HarePVService } from './HarePVService.js';
import type { HareClientMessage, PVMetaDTO, PVValueDTO } from './types.js';

// Seeded random orders of subscribes and unsubscribes in both forms, server
// steps, deliveries and link drops, for one client and one PV.

const RUNS = 5000;
const PV = 'P';
const RECONNECT_DELAY_MS = 1000;

const bytesOf = (text: string) => [...text].map((c) => c.charCodeAt(0));

function textValue(text: string): PVValueDTO {
  return {
    pv: PV,
    value: text,
    valueKind: 'string',
    severity: 'NO_ALARM',
    tsNs: 1700000000000000000,
    connected: true,
    error: null,
  } as PVValueDTO;
}

const META = { pv: PV, valueKind: 'string', writable: true } as PVMetaDTO;

/** A seeded random number generator (mulberry32): values in [0, 1). */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Channel {
  /** A Channel Access CHAR array; otherwise a string channel. */
  charArray: boolean;
  /** Chance that the server forgets the PV when its last subscriber leaves. */
  releaseChance: number;
}

/**
 * Hare as one client sees it for one PV. It reads messages in order and queues
 * its frames in `outbox`. A first value goes out as a `diff`; the metadata
 * comes later, with another `initial`. The text of a CHAR array is marked.
 */
class HareModel {
  latest: string | null = null;
  readonly outbox: unknown[] = [];
  private held = false;
  private numbers = false;
  private hasMeta = false;
  private describing = false;
  private initialDue = false;
  private diffDue = false;
  private updates = 0;
  private readonly charArray: boolean;

  constructor(charArray: boolean) {
    this.charArray = charArray;
  }

  receive(message: HareClientMessage, release: boolean): void {
    switch (message.type) {
      case 'subscribe':
        this.held = true;
        this.numbers = message.charArrays === 'numbers';
        this.sendInitial();
        if (this.latest !== null && !this.hasMeta) this.describing = true;
        break;
      case 'unsubscribe':
        this.leave(release);
        break;
    }
  }

  dropLink(release: boolean): void {
    this.outbox.length = 0;
    this.leave(release);
  }

  update(): void {
    if (!this.held) return;
    if (this.latest === null && !this.hasMeta) this.describing = true;
    this.updates += 1;
    this.latest = `v${this.updates}`;
    this.diffDue = true;
  }

  finishDescribe(): void {
    if (!this.describing) return;
    this.describing = false;
    this.hasMeta = true;
    this.initialDue = true;
  }

  flush(): void {
    if (this.held && this.initialDue) this.sendInitial();
    else if (this.held && this.diffDue) this.sendFrame('diff');
    this.initialDue = false;
    this.diffDue = false;
  }

  private leave(release: boolean): void {
    this.held = false;
    this.numbers = false;
    if (!release) return;
    this.latest = null;
    this.hasMeta = false;
    this.describing = false;
    this.initialDue = false;
    this.diffDue = false;
  }

  private sendInitial(): void {
    if (this.latest !== null || this.hasMeta) this.sendFrame('initial');
  }

  private sendFrame(type: 'initial' | 'diff'): void {
    const text = this.latest;
    this.outbox.push({
      type,
      data:
        text === null
          ? {}
          : { [PV]: { ...textValue(text), ...(this.charArray ? { charArray: true } : {}) } },
      ...(text !== null && this.charArray && this.numbers
        ? {
            numbers: {
              [PV]: {
                ...textValue(text),
                value: bytesOf(text),
                valueKind: 'waveform',
                charArray: true,
              },
            },
          }
        : {}),
      ...(type === 'initial' ? { meta: this.hasMeta ? { [PV]: META } : {} } : {}),
      count: text === null ? 0 : 1,
      timestamp: 1,
    });
  }
}

interface Listener {
  numbers: boolean;
  received: PVData[];
  unsubscribe: () => void;
}

/** One random run, then everything in flight delivered; returns every listener, left or not. */
async function run(seed: number, channel: Channel) {
  const random = seededRandom(seed);
  const { factory, instances } = createFakeWebSocketFactory();
  const service = new HarePVService({
    url: 'ws://host/hare/v1/ws/pvs',
    webSocketFactory: factory,
    reconnectDelaysMs: [RECONNECT_DELAY_MS],
  });
  const server = new HareModel(channel.charArray);
  service.connect();
  let socket: FakeWebSocket = instances[0]!;
  socket.open();

  const all: Listener[] = [];
  let listening: Listener[] = [];
  let read = 0; // messages of the current socket the server has read
  const release = () => random() < channel.releaseChance;
  const listen = (numbers: boolean) => {
    const received: PVData[] = [];
    const unsubscribe = service.subscribe(
      PV,
      (data) => received.push(data),
      numbers ? { charArrays: 'numbers' } : undefined
    );
    const listener = { numbers, received, unsubscribe };
    all.push(listener);
    listening.push(listener);
  };
  const leaveOne = () => {
    const listener = listening[Math.floor(random() * listening.length)];
    if (!listener) return undefined;
    listening = listening.filter((other) => other !== listener);
    listener.unsubscribe();
    return listener;
  };
  /** One listener leaves and another of its form joins, in one tick. */
  const replaceOne = () => {
    const listener = leaveOne();
    if (listener) listen(listener.numbers);
  };
  const serverReads = () => {
    if (read >= socket.sent.length) return false;
    server.receive(JSON.parse(socket.sent[read++]!) as HareClientMessage, release());
    return true;
  };
  const clientReads = () => {
    if (server.outbox.length === 0) return false;
    socket.message(server.outbox.shift());
    return true;
  };
  const reconnect = () => {
    socket.close(1006);
    server.dropLink(release());
    if (random() < 0.5) leaveOne();
    if (random() < 0.5) listen(random() < 0.5);
    vi.advanceTimersByTime(RECONNECT_DELAY_MS);
    socket = instances[instances.length - 1]!;
    read = 0;
    socket.open();
  };
  const drain = async () => {
    await Promise.resolve();
    while (serverReads() || clientReads());
  };
  // Each step with its weight.
  const steps: ReadonlyArray<readonly [number, () => unknown]> = [
    [13, () => listen(true)],
    [11, () => listen(false)],
    [16, leaveOne],
    [10, () => Promise.resolve()],
    [16, serverReads],
    [8, () => server.update()],
    [6, () => server.finishDescribe()],
    [7, () => server.flush()],
    [9, clientReads],
    [2, reconnect],
  ];
  const total = steps.reduce((sum, [weight]) => sum + weight, 0);
  const length = 6 + Math.floor(random() * 22);
  for (let i = 0; i < length; i++) {
    let pick = random() * total;
    const step = steps.find(([weight]) => (pick -= weight) < 0)!;
    await step[1]();
  }

  /** Everything in flight arrives, and the server sends all it has to send. */
  const settle = async () => {
    await drain();
    if (server.latest === null) server.update();
    server.finishDescribe();
    server.flush();
    await drain();
  };
  await settle();
  if (random() < 0.5) replaceOne();
  await settle();
  service.disconnect();
  return { all, listening, latest: server.latest };
}

describe('HarePVService: random orders of form changes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each<[string, Channel]>([
    ['a CHAR array', { charArray: true, releaseChance: 0 }],
    ['a CHAR array the server may forget', { charArray: true, releaseChance: 0.3 }],
    ['a string channel', { charArray: false, releaseChance: 0.3 }],
  ])(
    'every listener of %s ends on the latest value in its form',
    async (_name, channel) => {
      for (let seed = 1; seed <= RUNS; seed++) {
        const { all, listening, latest } = await run(seed, channel);
        for (const { numbers, received } of listening) {
          const values = received.filter((data) => data.connected).map((data) => data.value);
          const expected = numbers && channel.charArray ? bytesOf(latest!) : latest;
          expect(values[values.length - 1], `seed ${seed}`).toEqual(expected);
        }
        for (const { numbers, received } of all) {
          const values = received.filter((data) => data.connected).map((data) => data.value);
          if (!numbers) {
            expect(values.filter(Array.isArray), `bytes as text, seed ${seed}`).toEqual([]);
          } else if (channel.charArray) {
            expect(
              values.filter((value) => typeof value === 'string'),
              `text as bytes, seed ${seed}`
            ).toEqual([]);
          }
        }
      }
    },
    30000
  );
});
