"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import type { SyncWarning, DashboardPayload } from "@/lib/types";
import { fetchStream } from "./fetch-stream";

// Re-exported so components import it alongside the other dashboard types
// rather than reaching into lib/types directly.
export type { SyncWarning };

export type StepKey =
  | "config"
  | "contacts"
  | "opportunities"
  | "pautas"
  | "appointments"
  | "tasks"
  | "meta";

export type StepStatus =
  | "pending"
  | "loading"
  | "retrying"
  | "done"
  | "partial"
  | "error";

export interface StepState {
  status: StepStatus;
  count?: number;
}

export type StepMap = Record<StepKey, StepState>;

const INITIAL_STEPS: StepMap = {
  config: { status: "pending" },
  contacts: { status: "pending" },
  opportunities: { status: "pending" },
  pautas: { status: "pending" },
  appointments: { status: "pending" },
  tasks: { status: "pending" },
  meta: { status: "pending" },
};

// El shape lo define lib/types.ts, donde también lo leen lib/sync.ts (que lo
// produce) y lib/sync-store.ts (que lo gzipea a Postgres). El alias se queda para
// que los componentes sigan importando `DashboardData` de este hook.
export type DashboardData = DashboardPayload;

const BACKGROUND_REFRESH_POLL_MS = 5_000;
const BACKGROUND_REFRESH_TIMEOUT_MS = 11 * 60 * 1000;

export function useDashboardData(params?: {
  startDate?: string;
  endDate?: string;
}) {
  const [data, setData] = useState<DashboardData | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isError, setIsError] = useState(false);
  const [progress, setProgress] = useState<string>("Iniciando sincronización…");
  const [locationName, setLocationName] = useState<string>("");
  const [steps, setSteps] = useState<StepMap>(INITIAL_STEPS);
  const [elapsedMs, setElapsedMs] = useState(0);
  // El caché sirvió un payload viejo y el servidor lo está refrescando después
  // de responder. Mientras sea true el panel sondea el estado y, al terminar,
  // cambia los datos en pantalla sin recargar (ver el efecto de abajo).
  const [backgroundRefresh, setBackgroundRefresh] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const startedAtRef = useRef<number>(Date.now());
  // Wall-clock of the last `step` frame. A sync that stops producing steps is
  // stuck waiting on GHL, which used to look identical to a dead page — the
  // counters just froze with no explanation.
  const lastStepAtRef = useRef<number>(Date.now());

  const startDate = params?.startDate;
  const endDate = params?.endDate;

  const load = useCallback(async (sd?: string, ed?: string, fresh?: boolean) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    const searchParams = new URLSearchParams();
    if (sd) searchParams.set("startDate", sd);
    if (ed) searchParams.set("endDate", ed);
    // `fresh=1` le dice a la ruta que ignore el caché de Postgres y vaya a GHL.
    if (fresh) searchParams.set("fresh", "1");
    const qs = searchParams.toString();
    const url = `/api/dashboard${qs ? `?${qs}` : ""}`;

    setIsLoading(true);
    setIsError(false);
    // Una carga nueva reemplaza a la espera del refresco en segundo plano.
    setBackgroundRefresh(false);
    setProgress("Iniciando sincronización…");
    setSteps(INITIAL_STEPS);
    startedAtRef.current = Date.now();
    lastStepAtRef.current = Date.now();
    setElapsedMs(0);

    try {
      const result = await fetchStream<DashboardData>(
        url,
        setProgress,
        ctrl.signal,
        setLocationName,
        (step) => {
          lastStepAtRef.current = Date.now();
          setSteps((prev) => ({
            ...prev,
            [step.key]: { status: step.status, count: step.count },
          }));
        }
      );
      // Ignore the result of a fetch that has since been superseded (e.g. the
      // mount→abort→remount cycle from React StrictMode in dev or router.refresh
      // after login). Otherwise a stale fetch can clobber the newer one's state.
      if (ctrl.signal.aborted) return;
      setData(result);
      setBackgroundRefresh(Boolean(result.backgroundRefresh));
      if (result.locationName) setLocationName(result.locationName);
      setProgress("");
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        setIsError(true);
        setProgress("");
      }
    } finally {
      // Only the current (non-aborted) fetch may flip loading off. A superseded
      // fetch's finally must not turn off the spinner while the newer fetch is
      // still in flight — that was surfacing the empty dashboard behind the
      // loading screen.
      if (!ctrl.signal.aborted) setIsLoading(false);
    }
  }, []);

  // Load on mount and when date params change
  useEffect(() => {
    load(startDate, endDate);
    return () => {
      abortRef.current?.abort();
    };
  }, [load, startDate, endDate]);

  // Refresco en segundo plano: el servidor ya está sincronizando (after() en la
  // ruta) y aquí solo se espera a que termine. Se sondea /api/dashboard/status
  // — una fila sin payload — y cuando el candado se suelta se vuelve a pedir el
  // panel, que ahora sale del caché recién escrito. Esa segunda carga NO pasa
  // por load(): no enciende isLoading ni reinicia los pasos, así que el panel
  // se queda en pantalla y los datos simplemente cambian debajo.
  // En un ref y no en las dependencias: el propio cambio de datos movería la
  // fecha, re-correría el efecto y abortaría la carga que lo provocó.
  const shownFetchedAtRef = useRef<string | undefined>(undefined);
  shownFetchedAtRef.current = data?.meta?.fetchedAt;
  useEffect(() => {
    if (!backgroundRefresh) return;
    const ctrl = new AbortController();
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = () => {
      if (!ctrl.signal.aborted) setBackgroundRefresh(false);
    };

    const swapIn = async () => {
      try {
        const next = await fetchStream<DashboardData>("/api/dashboard", () => {}, ctrl.signal);
        if (ctrl.signal.aborted) return;
        setData(next);
        if (next.locationName) setLocationName(next.locationName);
      } catch {
        // Lo que está en pantalla sigue siendo válido; se queda.
      }
      // Pase lo que pase se deja de esperar: aunque el payload nuevo llegara
      // marcado otra vez, encadenar esperas dejaría el botón bloqueado sin fin.
      finish();
    };

    const poll = async () => {
      if (ctrl.signal.aborted) return;
      // El candado del servidor caduca a los 10 min; pasado eso ya no hay nada
      // que esperar.
      if (Date.now() - startedAt > BACKGROUND_REFRESH_TIMEOUT_MS) return finish();
      try {
        const res = await fetch("/api/dashboard/status", { signal: ctrl.signal, cache: "no-store" });
        if (res.ok) {
          const st = (await res.json()) as { syncedAt: string | null; refreshing: boolean };
          if (ctrl.signal.aborted) return;
          if (!st.refreshing) {
            const shownFetchedAt = shownFetchedAtRef.current;
            const newer =
              st.syncedAt != null &&
              (!shownFetchedAt || new Date(st.syncedAt).getTime() > new Date(shownFetchedAt).getTime());
            // Candado suelto sin dato más nuevo = el refresco falló: el servidor
            // conservó el último caché bueno, que es el que ya está en pantalla.
            return newer ? swapIn() : finish();
          }
        }
      } catch {
        if (ctrl.signal.aborted) return;
        // Un sondeo fallido no dice nada del sync; se reintenta en el siguiente.
      }
      timer = setTimeout(poll, BACKGROUND_REFRESH_POLL_MS);
    };

    timer = setTimeout(poll, BACKGROUND_REFRESH_POLL_MS);
    return () => {
      ctrl.abort();
      if (timer) clearTimeout(timer);
    };
  }, [backgroundRefresh]);

  // Drives the elapsed-time readout and stall detection. Runs only while
  // loading, so an idle dashboard carries no timer.
  useEffect(() => {
    if (!isLoading) return;
    const id = setInterval(() => setElapsedMs(Date.now() - startedAtRef.current), 1000);
    return () => clearInterval(id);
  }, [isLoading]);

  // No step frame in 15s. The sync is alive but waiting on GHL — the state that
  // used to render as a frozen screen with no explanation.
  const stalled = isLoading && elapsedMs > 0 && Date.now() - lastStepAtRef.current > 15_000;

  // ¿Esta carga es un sync en vivo contra GHL, o el caché sirviendo una fila de
  // Postgres? Decide cuál de las dos caras pinta la pantalla de carga: el detalle
  // por dataset solo tiene sentido en la primera.
  //
  // La señal es la llegada de un frame `step`, y SOLO esa. `progress` y
  // `locationName` no sirven: `load()` fija el primero en el cliente antes de que
  // la red conteste, y el segundo sobrevive de la carga anterior — los dos
  // estarían "encendidos" en ambos caminos. Los `step` solo salen del servidor,
  // y el camino caliente no emite ninguno: manda un único frame `data`.
  const liveSync = Object.values(steps).some((s) => s.status !== "pending");

  // Por defecto va en fresco: el botón "Actualizar" existe precisamente para
  // saltarse el caché. Un refresco que devolviera lo mismo que ya está en
  // pantalla se sentiría roto. El montaje inicial (el useEffect de arriba) NO
  // pasa por aquí, así que sí lee el caché — que es el punto de todo esto.
  const refresh = useCallback(
    (opts?: { fresh?: boolean }) => {
      load(startDate, endDate, opts?.fresh ?? true);
    },
    [load, startDate, endDate],
  );

  return {
    data,
    isLoading,
    isError,
    progress,
    locationName,
    steps,
    elapsedMs,
    stalled,
    liveSync,
    backgroundRefresh,
    refresh,
  };
}
