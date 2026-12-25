import { useState, useEffect, useCallback } from 'react';
import { usePVService } from './pvServiceContext.js';
import type { PVData, PVService, SubscribeOptions } from '@slaclab/canopy-client';
import { DISCONNECTED_PV } from '@slaclab/canopy-client';

export interface PVHandle extends PVData {
  address: string;
  put: (value: number | string | boolean) => void;
}

/** The last update a subscription delivered, tagged with what it was for. */
interface Received {
  service: PVService;
  pvName: string;
  charArrays: SubscribeOptions['charArrays'];
  data: PVData;
}

/**
 * The sole PV data access primitive.
 * Returns live PV data including value, alarm severity, connection status,
 * timestamp, units, and limits.
 *
 * The data is always for the current `pvName`: after the name (or the
 * service) changes, it is the service's cached snapshot for the new PV (or
 * the disconnected placeholder) until the new subscription delivers — never
 * the previous PV's value, nor what an earlier subscription to the same PV
 * delivered (A -> B -> A).
 *
 * `options` are passed to the service's `subscribe` and `getSnapshot` (e.g.
 * `{ charArrays: 'numbers' }` for a CHAR array's bytes). The subscription
 * follows `options.charArrays`, not the object: a new literal with the same
 * value on each render keeps the subscription.
 */
export function usePV(pvName: string | undefined, options?: SubscribeOptions): PVHandle {
  const service = usePVService();
  const [received, setReceived] = useState<Received | null>(null);
  const charArrays = options?.charArrays;

  useEffect(() => {
    if (!pvName) return;
    let active = true;
    const listener = (data: PVData) => {
      // A late update from a subscription already torn down is dropped.
      if (active) setReceived({ service, pvName, charArrays, data });
    };
    // Without `charArrays`, call it with two arguments, as a service without options expects.
    const unsubscribe = charArrays
      ? service.subscribe(pvName, listener, { charArrays })
      : service.subscribe(pvName, listener);
    return () => {
      active = false;
      unsubscribe();
      // Forget what this subscription delivered: going A -> B -> A must not
      // bring back A's old value and connection state before A's new
      // subscription delivers.
      setReceived(null);
    };
  }, [pvName, service, charArrays]);

  let data: PVData = DISCONNECTED_PV;
  if (pvName) {
    if (
      received !== null &&
      received.service === service &&
      received.pvName === pvName &&
      received.charArrays === charArrays
    ) {
      data = received.data;
    } else {
      const snapshot = charArrays
        ? service.getSnapshot(pvName, { charArrays })
        : service.getSnapshot(pvName);
      data = snapshot ?? DISCONNECTED_PV;
    }
  }

  const put = useCallback(
    (value: number | string | boolean) => {
      if (pvName) {
        service.put(pvName, value);
      }
    },
    [pvName, service]
  );

  return {
    ...data,
    address: pvName ?? '',
    put,
  };
}
