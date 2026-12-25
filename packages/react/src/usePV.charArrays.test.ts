import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { createElement } from 'react';
import type { ReactNode } from 'react';
import { DISCONNECTED_PV, HarePVService, MockPVService } from '@slaclab/canopy-client';
import type { PVData, PVService, SubscribeOptions } from '@slaclab/canopy-client';
import { createFakeWebSocketFactory } from '@slaclab/canopy-client/testing';
import { PVServiceProvider } from './PVServiceProvider.js';
import { usePV } from './usePV.js';

function wrapperFor(service: PVService) {
  return ({ children }: { children: ReactNode }) =>
    createElement(PVServiceProvider, { service, children });
}

const CHAR_TEXT_INITIAL = {
  type: 'initial',
  data: {
    'CHAR:TEXT': {
      pv: 'CHAR:TEXT',
      value: 'hi',
      valueKind: 'string',
      severity: 'NO_ALARM',
      tsNs: 1700000000000000000,
      connected: true,
      error: null,
    },
  },
  meta: {},
  count: 1,
};

afterEach(() => {
  cleanup();
});

describe('usePV with SubscribeOptions', () => {
  it('passes the options to subscribe and getSnapshot', () => {
    const service = new MockPVService();
    const subscribe = vi.spyOn(service, 'subscribe');
    const getSnapshot = vi.spyOn(service, 'getSnapshot');

    renderHook(() => usePV('TEMP:BLDG:1', { charArrays: 'numbers' }), {
      wrapper: wrapperFor(service),
    });

    expect(subscribe).toHaveBeenCalledWith('TEMP:BLDG:1', expect.any(Function), {
      charArrays: 'numbers',
    });
    expect(getSnapshot).toHaveBeenCalledWith('TEMP:BLDG:1', { charArrays: 'numbers' });
    service.disconnect();
  });

  it('passes the service no options argument when none are given', () => {
    const service = new MockPVService();
    const subscribe = vi.spyOn(service, 'subscribe');
    const getSnapshot = vi.spyOn(service, 'getSnapshot');

    renderHook(() => usePV('TEMP:BLDG:1'), { wrapper: wrapperFor(service) });

    expect(subscribe.mock.calls[0]).toHaveLength(2);
    expect(getSnapshot.mock.calls[0]).toEqual(['TEMP:BLDG:1']);
    service.disconnect();
  });

  it('keeps the subscription across re-renders with an equal options literal', () => {
    const service = new MockPVService();
    const subscribe = vi.spyOn(service, 'subscribe');

    const { rerender } = renderHook(
      ({ options }: { options?: SubscribeOptions }) => usePV('TEMP:BLDG:1', options),
      { wrapper: wrapperFor(service), initialProps: { options: { charArrays: 'numbers' } } }
    );
    rerender({ options: { charArrays: 'numbers' } });
    rerender({ options: { charArrays: 'numbers' } });
    expect(subscribe).toHaveBeenCalledTimes(1);

    // A changed form resubscribes.
    rerender({ options: undefined });
    expect(subscribe).toHaveBeenCalledTimes(2);
    service.disconnect();
  });

  it('returns no text snapshot on first render in the numbers form when a text listener exists', async () => {
    const { factory, instances } = createFakeWebSocketFactory();
    const service = new HarePVService({
      url: 'ws://host/hare/v1/ws/pvs',
      webSocketFactory: factory,
    });
    service.connect();
    instances[0]!.open();
    service.subscribe('CHAR:TEXT', () => {});
    await Promise.resolve();
    instances[0]!.message(CHAR_TEXT_INITIAL);
    expect(service.getSnapshot('CHAR:TEXT')?.value).toBe('hi');

    const seen: PVData['value'][] = [];
    const { result } = renderHook(
      () => {
        const pv = usePV('CHAR:TEXT', { charArrays: 'numbers' });
        seen.push(pv.value);
        return pv;
      },
      { wrapper: wrapperFor(service) }
    );

    expect(seen[0]).toBe(DISCONNECTED_PV.value);
    expect(seen).not.toContain('hi');
    expect(result.current.connected).toBe(false);

    // The upgraded initial delivers the bytes.
    await act(async () => {
      await Promise.resolve();
    });
    expect(instances[0]!.parsedSent()).toContainEqual({
      type: 'subscribe',
      pvNames: ['CHAR:TEXT'],
      charArrays: 'numbers',
    });
    act(() => {
      instances[0]!.message({
        ...CHAR_TEXT_INITIAL,
        numbers: {
          'CHAR:TEXT': {
            ...CHAR_TEXT_INITIAL.data['CHAR:TEXT'],
            value: [104, 105, 0],
            valueKind: 'waveform',
            charArray: true,
          },
        },
      });
    });
    expect(result.current.value).toEqual([104, 105, 0]);
    expect(result.current.charArray).toBe(true);
    service.disconnect();
  });
});
