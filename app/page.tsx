"use client"

import { useState, useEffect, useMemo } from "react"
import Image from "next/image"
import { useTheme } from "next-themes"
import { AnimatePresence } from "framer-motion"
import { PanelDashboard } from "@/components/dashboard/panel-dashboard"
import { DateRangeFilter } from "@/components/dashboard/date-range-filter"
import { filterByDateRange, resolveDateRange, type DateFilter } from "@/lib/date-range"
import {
  ActiveFiltersPill,
  MultiSelectFilter,
  type MultiSelectOption,
} from "@/components/dashboard/multi-select-filter"
import {
  buildCategoryOptions,
  withPinnedSelection,
  type CategoryOption,
} from "@/lib/category-filter"
import { NO_VALUE_KEY, NO_VALUE_LABEL } from "@/lib/opportunity-breakdown"
import {
  collectDesarrollos,
  desarrolloOf,
  DESARROLLO_PANELS,
  NO_DESARROLLO,
  PANEL_SCOPES,
  resolvePipelineId,
  scopeOpportunities,
  type PanelId,
} from "@/lib/panel-scope"
import {
  activeFilterCount,
  advisorKeyOf,
  applyPanelFilters,
  buildCampanaOptions,
  collectAdvisors,
  EMPTY_PANEL_FILTERS,
  NO_ASESOR,
  isDeletedUserLabel,
  type PanelFilters,
} from "@/lib/panel-filters"
import { buildPautaNamesByContact } from "@/lib/pauta-performance"
import { buildMetaAgenciaByOpp, buildMetaCampaignByAd, buildMetaCampaignByOpp, buildMetaPanelContext } from "@/lib/meta-attribution"
import { buildAgenciaOptions } from "@/lib/agencia"
import { format } from "date-fns"
import { es } from "date-fns/locale"
import { ConversationsChat } from "@/components/dashboard/conversations-chat"
import { LoadingScreen } from "@/components/dashboard/loading-screen"
import { SyncWarningBanner } from "@/components/dashboard/sync-warning-banner"
import { MetaConnectionPill } from "@/components/dashboard/meta-connection"
import { useDashboardData } from "@/hooks/use-dashboard-data"
import { useConversationsData } from "@/hooks/use-conversations-data"
import { useConversationActivity } from "@/hooks/use-conversation-activity"
import {
  Flag,
  Briefcase,
  Building2,
  LayoutGrid,
  MapPin,
  Megaphone,
  MessageSquare,
  UserRound,
  RefreshCw,
  Loader2,
  AlertCircle,
  Sun,
  Moon,
  Users,
  Target,
  ClipboardList,
  Sparkles,
  LogOut,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"

// GENERAL, un panel por desarrollo, y el asistente de IA.
type DashboardTab = PanelId | "conversations"

/** Las pestañas, en orden. GENERAL primero: es la vista de grupo. */
const PANEL_TABS = ["general", ...DESARROLLO_PANELS] as const satisfies readonly PanelId[]

/**
 * La marca de cada desarrollo, sacada del favicon o del isotipo de su propio
 * sitio y recortada al trazo (sin el aire del encuadre original).
 *
 * Se guardan con su PROPORCIÓN REAL, no cuadradas, y la pestaña las dibuja a
 * alto fijo con ancho libre: el isotipo de Cañadas son tres techos en 3.2:1 y
 * dentro de una caja cuadrada de 16px quedaba en una franja de 5px, invisible.
 *
 * Palmyra no tiene entrada a propósito: su sitio responde 403 y lo único
 * publicado es una tarjeta de marketing con un sello "PRÓXIMAMENTE" encima, sin
 * activo utilizable a este tamaño. Cae al icono genérico, que es lo honesto
 * mientras el desarrollo no arranque.
 */
const PANEL_MARKS: Partial<Record<PanelId, { src: string; w: number; h: number }>> = {
  atria: { src: "/atria-mark.png", w: 70, h: 64 },
  canadas: { src: "/canadas-mark.png", w: 205, h: 64 },
  lasierra: { src: "/lasierra-mark.png", w: 24, h: 32 },
  palmyra: { src: "/palmyra-mark.png", w: 66, h: 64 },
  saggita: { src: "/saggita-mark.png", w: 48, h: 64 },
  zanda: { src: "/zanda-mark.png", w: 68, h: 64 },
}

// Browser-tab title per view. The app is a single route, so the title is set
// imperatively — `metadata` in layout.tsx can only give one static fallback.
function tabTitle(tab: DashboardTab): string {
  if (tab === "conversations") return "Asistente IA - Lezgo Suite CRM"
  const { label } = PANEL_SCOPES[tab]
  return `${tab === "general" ? "General" : label} - Lezgo Suite CRM`
}

/**
 * De opción de categoría a fila del menú. El aviso de variante es lo único que
 * se compone aquí: el módulo cuenta las grafías, la UI decide cómo se lee.
 */
function toMenuOptions(
  options: CategoryOption[],
  selected: string[]
): MultiSelectOption[] {
  return withPinnedSelection(options, selected).map((o) => ({
    value: o.value,
    label: o.label,
    count: o.count,
    muted: o.muted,
    variantHint:
      o.variantCount > 1
        ? `${o.variantCount} grafías distintas de este valor — probable error de captura en el CRM`
        : undefined,
  }))
}

/**
 * Antigüedad en tiempo relativo. El panel se sirve de un caché en Postgres, así
 * que lo que está en pantalla puede tener minutos u horas: una hora de reloj
 * ("Actualizado 09:14") no dice si eso es de hoy temprano o de anteayer, y un
 * caché sin antigüedad visible miente por omisión.
 *
 * `_tick` no se usa dentro: existe solo para que React vuelva a llamar a esta
 * función cada minuto (ver el intervalo en el componente).
 */
function relativeAge(fetchedAt: string, _tick: number): string {
  const mins = Math.floor((Date.now() - new Date(fetchedAt).getTime()) / 60000)
  if (mins < 1) return "hace un momento"
  if (mins === 1) return "hace 1 minuto"
  if (mins < 60) return `hace ${mins} minutos`
  const hrs = Math.floor(mins / 60)
  if (hrs === 1) return "hace 1 hora"
  if (hrs < 24) return `hace ${hrs} horas`
  const days = Math.floor(hrs / 24)
  return days === 1 ? "hace 1 día" : `hace ${days} días`
}

const BACKGROUND_REFRESH_HINT =
  "Se están trayendo datos nuevos del CRM. Al terminar se cambian solos en pantalla; no hace falta recargar la página."

/**
 * El estado de la sincronización junto al botón "Actualizar". Tres caras: una
 * carga en curso (el progreso del sync), el refresco en segundo plano (la
 * leyenda, visible también en móvil porque explica por qué el botón está
 * bloqueado) y el reposo ("Actualizado hace X"). `tone` es el fondo donde vive:
 * la barra oscura de marca o la fila clara de pestañas cuando va en iframe.
 */
function SyncStatusLabel({
  isLoading,
  backgroundRefresh,
  progress,
  fetchedAt,
  nowTick,
  tone,
}: {
  isLoading: boolean
  backgroundRefresh: boolean
  progress: string
  fetchedAt?: string
  nowTick: number
  tone: "dark" | "light"
}) {
  const dark = tone === "dark"
  if (backgroundRefresh && !isLoading) {
    // La edad va a la vista, no solo en el tooltip: lo que el usuario necesita
    // saber mientras espera es de cuándo es lo que está leyendo.
    const age = fetchedAt ? relativeAge(fetchedAt, nowTick) : null
    return (
      <span
        role="status"
        title={BACKGROUND_REFRESH_HINT}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium",
          dark
            ? "border-white/15 bg-white/[0.07] text-white"
            : "border-border bg-muted text-foreground",
        )}
      >
        <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden />
        {age ? (
          <>
            <span className="sm:hidden">Datos de {age} · actualizando…</span>
            <span className="hidden sm:inline">Datos de {age} · actualizando en segundo plano…</span>
          </>
        ) : (
          <>
            <span className="sm:hidden">Actualizando…</span>
            <span className="hidden sm:inline">Actualizando en segundo plano…</span>
          </>
        )}
      </span>
    )
  }
  const text = isLoading
    ? progress || "Sincronizando…"
    : fetchedAt
      ? `Actualizado ${relativeAge(fetchedAt, nowTick)}`
      : ""
  return (
    <span
      className={cn(
        "hidden text-[11px] tabular-nums sm:inline",
        dark ? "text-white/55" : "text-muted-foreground",
      )}
    >
      {text}
    </span>
  )
}

export default function DashboardPage() {
  const { resolvedTheme, setTheme } = useTheme()
  const [mounted, setMounted] = useState(false)
  const [activeTab, setActiveTab] = useState<DashboardTab>("general")
  // El texto "Actualizado hace X" es relativo, así que tiene que re-renderizarse
  // solo; nada más en la página cambia para obligarlo.
  const [nowTick, setNowTick] = useState(0)

  useEffect(() => { setMounted(true) }, [])

  // Dentro de un iframe (el panel incrustado en el CRM) la barra de marca
  // sobra: el CRM ya trae la suya. Se decide tras montar — en el servidor no
  // hay `window` — y un `window.top` inaccesible también cuenta como iframe.
  const [embedded, setEmbedded] = useState(false)
  useEffect(() => {
    try {
      setEmbedded(window.self !== window.top)
    } catch {
      setEmbedded(true)
    }
  }, [])

  useEffect(() => {
    const id = setInterval(() => setNowTick((n) => n + 1), 60_000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => { document.title = tabTitle(activeTab) }, [activeTab])

  const {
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
  } = useDashboardData({})
  const { messages } = useConversationsData()
  // Actividad de conversaciones para la matriz de abandono. Va aparte del sync
  // principal (es un recorrido de miles de conversaciones) y su ESTADO viaja
  // con ella: con el mapa vacío la matriz acusaría abandono total. Arranca
  // cuando la carga principal terminó: a la vez, las dos se ahogan en 429.
  const {
    activity: conversationActivity,
    status: activityStatus,
    progress: activityProgress,
    meta: activityMeta,
    errorMessage: activityError,
    refresh: refreshActivity,
  } = useConversationActivity({ enabled: !isLoading || Boolean(data) })

  const [dateFilter, setDateFilter] = useState<DateFilter>({ preset: "all" })
  const dateRange = useMemo(() => resolveDateRange(dateFilter), [dateFilter])

  // Los cuatro filtros de alcance de la barra. Se aplican aquí, sobre el set
  // crudo y ANTES del corte por fecha, para que las slices filtradas y los sets
  // `all*` que resuelven los drill-downs vean el mismo universo: un drawer nunca
  // puede sacar a la luz un registro que los gráficos excluyeron. El asistente
  // de IA queda fuera a propósito, igual que del filtro de fechas.
  const baseOpportunities = data?.opportunities ?? []
  // Origen y canal viven en el CONTACTO en esta cuenta — ver categoryValuesOf.
  // Se arma sobre el set SIN filtrar por fecha, por la misma razón que los
  // drill-downs resuelven contra los sets `all*`.
  const contactById = useMemo(
    () => new Map((data?.contacts ?? []).map((c) => [c.id, c])),
    [data?.contacts]
  )
  // El contexto de Meta (índice, lo aprendido de los leads, cuenta = desarrollo)
  // se arma UNA vez sobre el set sin filtrar y baja a las siete pestañas.
  const metaPanel = useMemo(
    () =>
      data?.metaAds
        ? buildMetaPanelContext({
            meta: data.metaAds,
            allOpportunities: data.opportunities,
            contacts: data.contacts,
            pautas: data.pautas,
            pipelines: data.pipelines,
          })
        : null,
    [data?.metaAds, data?.opportunities, data?.contacts, data?.pautas, data?.pipelines]
  )
  // La campaña sale de Meta (por la cadena completa, si está conectado), luego
  // del objeto Pauta del contacto y luego del campo "Nombre Pauta" — ver
  // resolveCampanas. Sin acotar a desarrollo ni a fecha: el filtro es global y
  // el registro pudo crearse fuera de la ventana.
  const campanaCtx = useMemo(
    () => ({
      pautaNamesByContact: buildPautaNamesByContact(data?.pautas ?? []),
      metaCampaignByAd: buildMetaCampaignByAd(data?.metaAds),
      metaCampaignByOpp: metaPanel ? buildMetaCampaignByOpp(data?.opportunities ?? [], metaPanel.ctx) : null,
      metaAgenciaByOpp: metaPanel ? buildMetaAgenciaByOpp(data?.opportunities ?? [], metaPanel.ctx) : null,
    }),
    [data?.pautas, data?.metaAds, data?.opportunities, metaPanel]
  )
  const metaWarning = useMemo(
    () => data?.warnings?.find((w) => w.key === "meta") ?? null,
    [data?.warnings]
  )
  const [panelFilters, setPanelFilters] = useState<PanelFilters>(EMPTY_PANEL_FILTERS)
  const scopedOpportunities = useMemo(
    () =>
      applyPanelFilters(
        baseOpportunities,
        panelFilters,
        data?.pipelines,
        contactById,
        campanaCtx
      ),
    [baseOpportunities, panelFilters, data?.pipelines, contactById, campanaCtx]
  )

  // Las opciones y sus conteos se calculan SIN los filtros de panel puestos: si
  // se calcularan sobre el set ya filtrado, elegir una sucursal dejaría el menú
  // con una sola opción y sin manera de agregar otra.
  const desarrolloOptions = useMemo(() => {
    const pipelines = data?.pipelines
    const counts = new Map<string, number>()
    for (const o of baseOpportunities) {
      const d = desarrolloOf(o, pipelines)
      counts.set(d, (counts.get(d) ?? 0) + 1)
    }
    const named = collectDesarrollos(baseOpportunities, pipelines).map((value) => ({
      value,
      label: value,
      count: counts.get(value) ?? 0,
    }))
    const sinDesarrollo = counts.get(NO_DESARROLLO) ?? 0
    // La cubeta vacía siempre al final y en gris: no es un desarrollo, pero deja
    // esos registros alcanzables desde la barra.
    return sinDesarrollo > 0
      ? [...named, { value: NO_DESARROLLO, label: NO_DESARROLLO, count: sinDesarrollo, muted: true }]
      : named
  }, [baseOpportunities, data?.pipelines])

  // Los asesores salen de los DATOS, no de una lista escrita a mano: la
  // subcuenta tiene ~24 asesores activos y una lista fija se desactualiza en
  // silencio la primera vez que entra alguien nuevo al equipo.
  const asesorOptions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const o of baseOpportunities) {
      const key = advisorKeyOf(o)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    const named = collectAdvisors(baseOpportunities).map((a) => ({
      value: a.key,
      label: a.label,
      count: counts.get(a.key) ?? 0,
      muted: isDeletedUserLabel(a.label),
    }))
    const sinAsesor = counts.get(NO_ASESOR) ?? 0
    return sinAsesor > 0
      ? [...named, { value: NO_ASESOR, label: NO_ASESOR, count: sinAsesor, muted: true }]
      : named
  }, [baseOpportunities])

  // Las opciones de origen y canal se acotan al pipeline de la pestaña activa y
  // al rango de fechas —así los conteos hablan de lo que el panel está
  // mostrando— pero NO a los filtros de panel: si se calcularan sobre el set ya
  // filtrado, marcar "Meta" borraría del menú todo lo demás.
  //
  // Es una regla distinta de la de sucursal y asesor, que se calculan sobre el
  // set completo. Está documentado en el spec como divergencia conocida.
  const categoryBase = useMemo(() => {
    if (activeTab === "conversations") return []
    const scoped = scopeOpportunities(baseOpportunities, activeTab, data?.pipelines ?? [])
    return filterByDateRange(scoped, (o) => o.createdAt, dateRange)
  }, [baseOpportunities, activeTab, data?.pipelines, dateRange])

  const origenOptions = useMemo(
    () => toMenuOptions(buildCategoryOptions(categoryBase, "origen", contactById), panelFilters.origen),
    [categoryBase, panelFilters.origen, contactById]
  )
  const canalOptions = useMemo(
    () => toMenuOptions(buildCategoryOptions(categoryBase, "canal", contactById), panelFilters.canal),
    [categoryBase, panelFilters.canal, contactById]
  )

  // Campaña: misma base que origen y canal (pestaña + fecha, sin los filtros de
  // panel). Dentro de un desarrollo, de los nombres que vienen del objeto Pauta
  // solo se LISTAN los de ese desarrollo — el mismo corte que "Rendimiento por
  // pauta" —, pero se cuentan con el contexto sin acotar que usa el filtro, para
  // que el número sea lo que queda al marcar.
  const campanaOptions = useMemo((): MultiSelectOption[] => {
    if (activeTab === "conversations") return []
    const pipelines = data?.pipelines ?? []
    const pipelineId = resolvePipelineId(pipelines, activeTab)
    let allowed: Set<string> | null = null
    if (pipelineId !== null) {
      const desarrollo =
        pipelines.find((p) => p.id === pipelineId)?.name?.trim() || PANEL_SCOPES[activeTab].label
      allowed = new Set(
        [...buildPautaNamesByContact(data?.pautas ?? [], desarrollo).values()].flat()
      )
    }
    const options = buildCampanaOptions(categoryBase, campanaCtx, allowed)
    // Lo marcado se queda visible aunque la pestaña o la fecha lo dejen en cero:
    // si desapareciera del menú no habría manera de desmarcarlo.
    const present = new Set(options.map((o) => o.value))
    const pinned = panelFilters.campanas
      .filter((v) => !present.has(v))
      .map((value) => ({ value, count: 0, muted: true }))
    return [...options, ...pinned].map((o) => ({
      value: o.value,
      label: o.value,
      count: o.count,
      muted: o.muted,
    }))
  }, [activeTab, data?.pipelines, data?.pautas, categoryBase, campanaCtx, panelFilters.campanas])

  // Agencia: misma base que campaña. Las tres agencias se listan siempre, aunque
  // estén en cero — ver buildAgenciaOptions.
  const agenciaOptions = useMemo((): MultiSelectOption[] => {
    if (activeTab === "conversations") return []
    return buildAgenciaOptions(categoryBase, campanaCtx.pautaNamesByContact, contactById, campanaCtx.metaAgenciaByOpp).map(
      (o) => ({ value: o.value, label: o.value, count: o.count, muted: o.muted })
    )
  }, [activeTab, categoryBase, campanaCtx, contactById])

  // Human label of the active date filter, for the PDF report cover.
  const periodLabel = useMemo(() => {
    const base = (() => {
      switch (dateFilter.preset) {
        case "week": return "Últimos 7 días"
        case "month": return "Últimos 30 días"
        case "3m": return "Últimos 3 meses"
        case "6m": return "Últimos 6 meses"
        case "custom":
          if (!dateRange) return "Todo el historial"
          return `${format(dateRange.from, "d MMM yyyy", { locale: es })} – ${format(dateRange.to, "d MMM yyyy", { locale: es })}`
        default: return "Todo el historial"
      }
    })()

    // El alcance del reporte incluye los filtros de la barra, no solo la fecha:
    // una portada que calla que el panel está recortado es una portada que miente.
    const list = (values: string[]) =>
      values.map((v) => (v === NO_VALUE_KEY ? NO_VALUE_LABEL : v)).join(", ")
    const parts = [base]
    if (panelFilters.desarrollos.length)
      parts.push(`Desarrollo: ${list(panelFilters.desarrollos)}`)
    if (panelFilters.asesores.length) {
      // Las claves son nombres normalizados; la etiqueta legible vive en las
      // opciones del menú, que ya se derivaron de los datos.
      const names = panelFilters.asesores.map(
        (k) => asesorOptions.find((a) => a.value === k)?.label ?? k
      )
      parts.push(`Asesor: ${names.join(", ")}`)
    }
    if (panelFilters.origen.length) parts.push(`Origen: ${list(panelFilters.origen)}`)
    if (panelFilters.canal.length) parts.push(`Canal: ${list(panelFilters.canal)}`)
    if (panelFilters.campanas.length) parts.push(`Campaña: ${panelFilters.campanas.join(", ")}`)
    if (panelFilters.agencias.length) parts.push(`Agencia: ${panelFilters.agencias.join(", ")}`)
    return parts.join(" · ")
  }, [dateFilter.preset, dateRange, panelFilters, asesorOptions])

  const contacts = useMemo(
    () => filterByDateRange(data?.contacts ?? [], (c) => c.createdAt, dateRange),
    [data?.contacts, dateRange]
  )
  const opportunities = useMemo(
    () => filterByDateRange(scopedOpportunities, (o) => o.createdAt, dateRange),
    [scopedOpportunities, dateRange]
  )
  const calls = useMemo(
    () => filterByDateRange(data?.calls ?? [], (c) => c.createdAt, dateRange),
    [data?.calls, dateRange]
  )
  const appointments = useMemo(
    () => filterByDateRange(data?.appointments ?? [], (a) => a.startTime, dateRange),
    [data?.appointments, dateRange]
  )
  const tasks = useMemo(
    () => filterByDateRange(data?.tasks ?? [], (t) => t.createdAt ?? t.dueDate, dateRange),
    [data?.tasks, dateRange]
  )
  const pautas = useMemo(
    () => filterByDateRange(data?.pautas ?? [], (p) => p.createdAt, dateRange),
    [data?.pautas, dateRange]
  )
  const filteredMessages = useMemo(
    () => filterByDateRange(messages, (m) => m.createdAt, dateRange),
    [messages, dateRange]
  )
  const availableMembers = data?.members ?? []
  const availableTags = data?.tags ?? []

  const isInitialLoad = isLoading && !data
  // Con un refresco corriendo en el servidor, uno manual lanzaría un segundo
  // sync contra GHL a la vez: los dos se ahogarían en 429.
  const refreshLocked = isLoading || backgroundRefresh

  return (
    <>
    <AnimatePresence>
      {isInitialLoad && (
        <LoadingScreen
          key="loader"
          progress={progress}
          locationName={locationName}
          steps={steps}
          elapsedMs={elapsedMs}
          stalled={stalled}
          liveSync={liveSync}
        />
      )}
    </AnimatePresence>
    <div className="flex min-h-screen flex-col bg-background">
      {/* Header — fuera cuando el panel va incrustado en el CRM; el estado de
          la sincronización y "Actualizar" pasan entonces a la fila de pestañas. */}
      {!embedded && (
      <header className="border-b border-[#335577]/20 bg-[#0D172F] px-4 py-3 text-white shadow-none sm:px-6 sm:py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="flex min-w-0 items-center gap-3">
            <Image
              src="/logo-mark.png"
              alt="Lezgo Suite"
              width={2851}
              height={3371}
              priority
              className="h-9 w-auto shrink-0"
            />
            <div className="min-w-0">
              <h1 className="truncate text-[15px] font-semibold leading-tight tracking-tight">Lezgo Suite Analíticas</h1>
            </div>
            {locationName && (
              <>
                <span aria-hidden className="hidden h-6 w-px shrink-0 bg-white/15 sm:block" />
                <span className="hidden min-w-0 max-w-[220px] truncate text-[13px] font-medium text-white/80 sm:inline-block">
                  {locationName}
                </span>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-1.5 sm:gap-2">
            {isError && (
              <div className="flex items-center gap-1.5 rounded-md bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
                <AlertCircle className="h-3.5 w-3.5" />
                Error al cargar datos
              </div>
            )}
            {!isLoading && data && (
              <TooltipProvider delayDuration={200}>
                <div className="flex items-center gap-1.5">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="inline-flex cursor-default items-center gap-1 rounded-md border border-white/15 bg-white/[0.07] px-2 py-1 text-[11px] font-medium tabular-nums text-white">
                        <Users className="h-3 w-3 text-white/45" />
                        {data.contacts.length.toLocaleString("es-MX")}
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">Contactos cargados</TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="inline-flex cursor-default items-center gap-1 rounded-md border border-white/15 bg-white/[0.07] px-2 py-1 text-[11px] font-medium tabular-nums text-white">
                        <Target className="h-3 w-3 text-white/45" />
                        {data.opportunities.length.toLocaleString("es-MX")}
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">Oportunidades cargadas</TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="inline-flex cursor-default items-center gap-1 rounded-md border border-white/15 bg-white/[0.07] px-2 py-1 text-[11px] font-medium tabular-nums text-white">
                        <ClipboardList className="h-3 w-3 text-white/45" />
                        {(data?.pautas ?? []).length.toLocaleString("es-MX")}
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">Pautas cargadas</TooltipContent>
                  </Tooltip>
                </div>
              </TooltipProvider>
            )}
            <SyncStatusLabel
              isLoading={isLoading}
              backgroundRefresh={backgroundRefresh}
              progress={progress}
              fetchedAt={data?.meta?.fetchedAt}
              nowTick={nowTick}
              tone="dark"
            />

            <MetaConnectionPill warnings={data?.warnings ?? []} onConnected={() => refresh()} />

            <Button
              variant="default"
              size="sm"
              className="h-8 gap-1.5 rounded-lg text-xs font-medium"
              onClick={() => refresh()}
              disabled={refreshLocked}
              title={backgroundRefresh ? BACKGROUND_REFRESH_HINT : undefined}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? "animate-spin" : ""}`} />
              <span className="hidden sm:inline">Actualizar</span>
            </Button>
            
            {isLoading && <Loader2 className="h-4 w-4 animate-spin text-white/80" />}

            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 rounded-lg text-white/70 hover:bg-white/10 hover:text-white"
              onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
              aria-label="Cambiar tema"
            >
              {mounted && resolvedTheme === "dark" ? (
                <Sun className="h-4 w-4" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </Button>

            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 rounded-lg text-white/70 hover:bg-white/10 hover:text-white"
              onClick={async () => {
                await fetch("/api/auth/logout", { method: "POST" })
                // A full page load, not a router push: this drops all client-side
                // dashboard state, so the next client to log in on this browser
                // can't see the previous client's data behind a cached React tree.
                window.location.href = "/login"
              }}
              aria-label="Cerrar sesión"
            >
              <LogOut className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </header>
      )}

      {data?.warnings && data.warnings.length > 0 && (
        <SyncWarningBanner
          warnings={data.warnings}
          onRetry={() => refresh()}
          isLoading={isLoading}
        />
      )}

      <nav className="border-b border-border bg-card px-4 sm:px-6" aria-label="Vistas del panel">
        {/* Ocho pestañas no caben en un teléfono: la fila se desplaza en vez de
            apretarse hasta romper las etiquetas. */}
        <div className="flex items-center gap-3">
        {/* overflow-x-auto vuelve "auto" también el eje vertical, y el subrayado
            de la pestaña activa (-bottom-px) desbordaba 1px: eso pintaba una
            barra de scroll vertical. pb-px/-mb-px le da ese pixel sin mover la
            fila; las barras se ocultan (la fila se sigue desplazando). */}
        <div className="-mb-px flex min-w-0 flex-1 gap-5 overflow-x-auto overflow-y-hidden pb-px [scrollbar-width:none] sm:gap-8 [&::-webkit-scrollbar]:hidden">
          {[
            ...PANEL_TABS.map((id) => ({
              id: id as DashboardTab,
              label: id === "general" ? "GENERAL" : PANEL_SCOPES[id].label,
              icon: id === "general" ? LayoutGrid : Building2,
              mark: PANEL_MARKS[id] ?? null,
            })),
            {
              id: "conversations" as DashboardTab,
              label: "Asistente IA",
              icon: Sparkles,
              mark: null,
            },
          ].map(({ id, label, icon: Icon, mark }) => {
            const active = activeTab === id
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={cn(
                  "relative flex shrink-0 items-center gap-2 whitespace-nowrap py-3 text-sm font-medium transition-colors duration-200",
                  active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {mark ? (
                  <Image
                    src={mark.src}
                    alt=""
                    width={mark.w}
                    height={mark.h}
                    aria-hidden
                    className={cn(
                      // Alto fijo y ancho libre: cada marca conserva su
                      // proporción en vez de aplastarse en un cuadrado.
                      "h-4 w-auto max-w-[26px] shrink-0 object-contain transition-opacity duration-200",
                      active ? "opacity-100" : "opacity-60",
                    )}
                  />
                ) : (
                  <Icon className="h-4 w-4 shrink-0" aria-hidden />
                )}
                {label}
                {active && (
                  <span className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-primary" />
                )}
              </button>
            )
          })}
        </div>
        {embedded && (
          <div className="flex shrink-0 items-center gap-2 py-1.5">
            <SyncStatusLabel
              isLoading={isLoading}
              backgroundRefresh={backgroundRefresh}
              progress={progress}
              fetchedAt={data?.meta?.fetchedAt}
              nowTick={nowTick}
              tone="light"
            />
            <Button
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 rounded-lg text-xs font-medium"
              onClick={() => refresh()}
              disabled={refreshLocked}
              title={backgroundRefresh ? BACKGROUND_REFRESH_HINT : undefined}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? "animate-spin" : ""}`} />
              <span className="hidden sm:inline">Actualizar</span>
            </Button>
          </div>
        )}
        </div>
      </nav>

      {activeTab !== "conversations" && (
        <DateRangeFilter
          value={dateFilter}
          onChange={setDateFilter}
          filters={
            <>
              <MultiSelectFilter
                label="Desarrollo"
                icon={MapPin}
                options={desarrolloOptions}
                selected={panelFilters.desarrollos}
                onChange={(desarrollos) => setPanelFilters((f) => ({ ...f, desarrollos }))}
                emptyMessage="Ninguna oportunidad resuelve su desarrollo"
              />
              <MultiSelectFilter
                label="Asesor"
                icon={UserRound}
                options={asesorOptions}
                selected={panelFilters.asesores}
                onChange={(asesores) => setPanelFilters((f) => ({ ...f, asesores }))}
                emptyMessage="Ninguna oportunidad tiene asesor asignado"
                searchable
              />
              <MultiSelectFilter
                label="Origen de lead"
                icon={Megaphone}
                options={origenOptions}
                selected={panelFilters.origen}
                onChange={(origen) => setPanelFilters((f) => ({ ...f, origen }))}
                emptyMessage="Sin valores en este periodo"
                searchable
              />
              <MultiSelectFilter
                label="Canal de contacto"
                icon={MessageSquare}
                options={canalOptions}
                selected={panelFilters.canal}
                onChange={(canal) => setPanelFilters((f) => ({ ...f, canal }))}
                emptyMessage="Sin valores en este periodo"
                searchable
              />
              <MultiSelectFilter
                label="Campaña"
                icon={Flag}
                options={campanaOptions}
                selected={panelFilters.campanas}
                onChange={(campanas) => setPanelFilters((f) => ({ ...f, campanas }))}
                emptyMessage="Sin Pautas en este periodo"
                searchable
              />
              <MultiSelectFilter
                label="Agencia"
                icon={Briefcase}
                options={agenciaOptions}
                selected={panelFilters.agencias}
                onChange={(agencias) => setPanelFilters((f) => ({ ...f, agencias }))}
                emptyMessage="Sin oportunidades en este periodo"
              />
              <ActiveFiltersPill
                count={activeFilterCount(panelFilters)}
                onClear={() => setPanelFilters(EMPTY_PANEL_FILTERS)}
              />
            </>
          }
        />
      )}

      {/* Dashboard Content */}
      <div className="flex-1 pt-2 pb-6">
        {/* Un solo panel para los siete alcances: `panel` decide el embudo y
            lib/panel-scope.ts decide qué significa. La superficie de props es la
            misma para todos — las slices cortadas por fecha para los gráficos,
            más los sets `all*` sin filtrar como tablas de lookup de los joins de
            drill-down. */}
        {activeTab !== "conversations" && (
          <PanelDashboard
            key={activeTab}
            panel={activeTab}
            opportunities={opportunities}
            allOpportunities={scopedOpportunities}
            contacts={contacts}
            allContacts={data?.contacts ?? []}
            pautas={pautas}
            allPautas={data?.pautas ?? []}
            pipelines={data?.pipelines ?? []}
            tasks={tasks}
            allTasks={data?.tasks ?? []}
            unfilteredOpportunities={data?.opportunities ?? []}
            conversationActivity={conversationActivity}
            activityStatus={activityStatus}
            activityProgress={activityProgress}
            activityMeta={activityMeta}
            activityError={activityError}
            onRetryActivity={refreshActivity}
            calls={calls}
            messages={filteredMessages}
            allMessages={messages}
            appointments={appointments}
            allAppointments={data?.appointments ?? []}
            members={availableMembers}
            locationId={data?.locationId ?? ""}
            locationName={locationName ?? undefined}
            periodLabel={periodLabel}
            dateRange={dateRange}
            metaPanel={metaPanel}
            metaWarning={metaWarning}
            locationCreatedAt={data?.meta?.locationCreatedAt}
            panelFilters={panelFilters}
          />
        )}
        {/* Kept permanently mounted (hidden when inactive) so the AI chat
            history survives switching to the panel tabs. */}
        {/* The AI assistant always sees the full (unfiltered) dataset — the
            date filter bar is hidden on this tab. */}
        <div className={cn(activeTab !== "conversations" && "hidden")}>
          <ConversationsChat
            dataset={{
              contacts: data?.contacts ?? [],
              opportunities: data?.opportunities ?? [],
              pautas: data?.pautas ?? [],
              appointments: data?.appointments ?? [],
              messages,
              tasks: data?.tasks ?? [],
              calls: data?.calls ?? [],
              pipelines: data?.pipelines ?? [],
              metaAds: data?.metaAds ?? null,
            }}
            locationId={data?.locationId}
          />
        </div>
      </div>
    </div>
    </>
  )
}
