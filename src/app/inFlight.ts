export type InFlightGuard = {
  run<T>(key: string, fn: () => Promise<T>): Promise<T>;
  isRunning(key: string): boolean;
  clear(): void;
};

export function createInFlightGuard(): InFlightGuard {
  const pending = new Map<string, Promise<unknown>>();
  return {
    run<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const existing = pending.get(key);
      if (existing) return existing as Promise<T>;
      let promise: Promise<T>;
      try {
        promise = fn();
      } catch (err) {
        return Promise.reject(err);
      }
      pending.set(key, promise);
      const release = () => {
        if (pending.get(key) === promise) pending.delete(key);
      };
      promise.then(release, release);
      return promise;
    },
    isRunning: (key) => pending.has(key),
    clear: () => pending.clear(),
  };
}
