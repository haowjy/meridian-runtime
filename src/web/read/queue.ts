interface Lane {
  active: number;
  pending: Array<() => void>;
}

export class HostQueue {
  private readonly lanes = new Map<string, Lane>();

  constructor(private readonly slots: number) {
    if (!Number.isSafeInteger(slots) || slots < 1)
      throw new RangeError("Expected at least one slot per host");
  }

  async run<T>(url: URL, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    const host = url.hostname;
    let lane = this.lanes.get(host);
    if (!lane) {
      lane = { active: 0, pending: [] };
      this.lanes.set(host, lane);
    }

    if (lane.active < this.slots) {
      lane.active++;
    } else {
      const { pending } = lane;
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          signal?.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          pending.splice(pending.indexOf(start), 1);
          reject(signal?.reason);
        };
        pending.push(start);
        signal?.addEventListener("abort", cancel, { once: true });
      });
    }

    try {
      signal?.throwIfAborted();
      return await work();
    } finally {
      const next = lane.pending.shift();
      if (next) next();
      else if (--lane.active === 0) this.lanes.delete(host);
    }
  }
}
