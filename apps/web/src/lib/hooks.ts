import { useCallback, useEffect, useRef, useState } from "react";

export interface AsyncState<T> {
  data: T | undefined;
  error: Error | null;
  loading: boolean;
  reload: () => void;
}

/**
 * Loads `fn` on mount and whenever `deps` change; re-polls every `intervalMs` if given.
 * Keeps the last good data while refreshing, so polling never flashes a skeleton.
 * Polling stops after a 401/403: retrying a refused key or token only repeats the refusal.
 */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[], intervalMs?: number): AsyncState<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      let refused = false;
      try {
        const v = await fnRef.current();
        if (!alive) return;
        setData(v);
        setError(null);
      } catch (err) {
        const status = (err as { status?: unknown }).status;
        refused = status === 401 || status === 403;
        if (alive) setError(err as Error);
      } finally {
        if (alive) {
          setLoading(false);
          if (intervalMs && !refused) timer = setTimeout(run, intervalMs);
        }
      }
    };
    setLoading(true);
    void run();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, intervalMs]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading: loading && data === undefined, reload };
}

/** Subscribes to a Server-Sent Events stream; returns the latest parsed payload of `event`. */
export function useEventStream<T>(url: string | null, event: string): { data: T | undefined; connected: boolean } {
  const [data, setData] = useState<T>();
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    if (!url) return;
    const es = new EventSource(url);
    es.addEventListener(event, (e) => {
      setConnected(true);
      try {
        setData(JSON.parse((e as MessageEvent<string>).data) as T);
      } catch {
        /* ignore malformed frame */
      }
    });
    es.onerror = () => setConnected(false);
    return () => es.close();
  }, [url, event]);
  return { data, connected };
}

/** A value persisted to localStorage (or sessionStorage). */
export function useStoredState(key: string, storage: "local" | "session" = "local"): [string | null, (v: string | null) => void] {
  const store = storage === "local" ? localStorage : sessionStorage;
  const [value, setValue] = useState<string | null>(() => store.getItem(key));
  const set = useCallback((v: string | null) => {
    if (v === null) store.removeItem(key);
    else store.setItem(key, v);
    setValue(v);
  }, [key, store]);
  return [value, set];
}

/** Re-renders every `ms` (for "x seconds ago" labels). */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
