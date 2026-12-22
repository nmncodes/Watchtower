'use client';

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useTheme } from 'next-themes';
import { format, isSameDay } from 'date-fns';
import { ChevronLeft, ChevronRight, Pause, Play } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  collapse,
  diagnose,
  downstreamOf,
  formatDuration,
  formatMs,
  headline,
  joinNames,
  MINUTE,
  orderByDependency,
  quantile,
  serviceStatus,
  upstreamOf,
  type Diagnosis,
  type Fleet,
  type Grain,
} from '@/lib/engine';
import { DiagnosisPanel, statusColor, STATUS_WORD } from './diagnosis-panel';
import { fleetScale, Strip, yOf } from './strip';
import { RANGE_MS, type WarRoomRange } from './use-fleet';

const STEP = 5 * MINUTE;
/** How much history one second of playback covers. */
const PLAYBACK_MS_PER_SECOND = 40 * MINUTE;
const STRIP_HEIGHT = 68;

const DRAW_GRAIN: Record<WarRoomRange, Grain> = { '24h': 'M15', '3d': 'M15', '7d': 'H1' };

interface WarRoomProps {
  fleet: Fleet;
  range: WarRoomRange;
  onRange: (range: WarRoomRange) => void;
  /** open at this moment instead of now */
  initialAt?: number;
  monitorLinks?: boolean;
  note?: React.ReactNode;
}

interface Reading {
  tone: 'calm' | 'slow' | 'down';
  text: string;
  diagnoses: Map<string, Diagnosis>;
}

export function WarRoom({ fleet, range, onRange, initialAt, monitorLinks = false, note }: WarRoomProps) {
  const { resolvedTheme } = useTheme();
  const to = fleet.now;
  const from = Math.max(fleet.from, to - RANGE_MS[range]);

  // null means "now", and keeps following it as new checks arrive
  const [scrubbed, setScrubbed] = useState<number | null>(initialAt ?? null);
  const [playing, setPlaying] = useState(false);
  const [pinned, setPinned] = useState<string | null>(null);
  const at = Math.min(to, Math.max(from, scrubbed ?? to));
  const chart = useRef<HTMLDivElement>(null);

  const rows = useMemo(() => orderByDependency(fleet.services.filter((s) => !s.paused)), [fleet]);
  const scale = useMemo(() => fleetScale(fleet.services), [fleet]);
  const jobScales = useMemo(
    () => new Map(fleet.services.filter((s) => s.kind === 'HEARTBEAT').map((s) => [s.id, { ...fleetScale([s]), ticks: [] }])),
    [fleet]
  );
  const deploys = useMemo(() => {
    const byService = new Map<string, number[]>();
    for (const d of fleet.deploys ?? []) byService.set(d.serviceId, [...(byService.get(d.serviceId) ?? []), d.at]);
    return byService;
  }, [fleet]);
  const incidents = useMemo(() => fleet.incidents.filter((i) => (i.resolvedAt ?? to) >= from), [fleet, from, to]);

  // Reading the fleet costs ~20 ms, so remember each moment already visited.
  const cache = useMemo(() => ({ fleet, readings: new Map<number, Reading>() }), [fleet]);
  const read = useCallback(
    (moment: number): Reading => {
      const known = cache.readings.get(moment);
      if (known) return known;
      const diagnoses = new Map<string, Diagnosis>();
      for (const service of cache.fleet.services) {
        const found = diagnose(cache.fleet, service.id, moment);
        if (found) diagnoses.set(service.id, found);
      }
      const reading = { ...headline(cache.fleet, moment, diagnoses), diagnoses };
      cache.readings.set(moment, reading);
      return reading;
    },
    [cache]
  );
  const settled = useDeferredValue(scrubbed === null ? to : Math.round(at / STEP) * STEP);
  const reading = useMemo(() => read(settled), [read, settled]);

  // Unless a service was picked, show whichever one is the root of the trouble.
  const focusId = useMemo(() => {
    if (pinned && rows.some((r) => r.service.id === pinned)) return pinned;
    const failing = [...reading.diagnoses.values()].sort(
      (a, b) =>
        Number(b.mode === 'failing') - Number(a.mode === 'failing') ||
        b.blastRadius.length - a.blastRadius.length ||
        Number(b.rootId === b.serviceId) - Number(a.rootId === a.serviceId)
    );
    return failing[0]?.rootId ?? rows[rows.length - 1]?.service.id ?? null;
  }, [pinned, reading, rows]);
  const focus = fleet.services.find((s) => s.id === focusId) ?? null;
  const related = useMemo(
    () => new Set(focus ? [focus.id, ...upstreamOf(fleet.services, focus.id).map((s) => s.id), ...downstreamOf(fleet.services, focus.id).map((s) => s.id)] : []),
    [fleet, focus]
  );

  const seek = useCallback(
    (moment: number) => {
      setScrubbed(moment >= to - STEP / 2 ? null : Math.max(from, moment));
    },
    [from, to]
  );

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const elapsed = now - last;
      last = now;
      setScrubbed((current) => {
        const next = (current ?? to) + (elapsed / 1000) * PLAYBACK_MS_PER_SECOND;
        if (next < to) return next;
        setPlaying(false);
        return null;
      });
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, to]);

  const togglePlay = () => {
    if (!playing && (scrubbed === null || at >= to - STEP)) setScrubbed(from);
    setPlaying(!playing);
  };

  /** Start an hour and a half early, so the warning signs are visible too. */
  const openIncident = (startedAt: number, play: boolean) => {
    setPinned(null);
    seek(play ? startedAt - 90 * MINUTE : startedAt + 20 * MINUTE);
    setPlaying(play);
  };
  // One broken database is one incident, however many services it took down.
  const stories = useMemo(() => {
    const told = incidents.map((incident) => {
      const moment = Math.round(Math.min(to, (incident.resolvedAt ?? to) - STEP) / STEP) * STEP;
      return { incident, diagnosis: read(moment).diagnoses.get(incident.serviceId) ?? null, dragged: [] as string[] };
    });
    return told
      .filter((story) => {
        const { incident, diagnosis } = story;
        if (!diagnosis || diagnosis.rootId === incident.serviceId) return true;
        const root = told.find(
          (t) =>
            t.incident.serviceId === diagnosis.rootId &&
            t.incident.startedAt <= incident.startedAt + 15 * MINUTE &&
            (t.incident.resolvedAt ?? to) >= incident.startedAt
        );
        root?.dragged.push(fleet.services.find((s) => s.id === incident.serviceId)?.name ?? '');
        return !root;
      })
      .reverse();
  }, [incidents, read, to, fleet]);
  const starts = useMemo(() => stories.map((s) => s.incident.startedAt).sort((a, b) => a - b), [stories]);
  const previous = starts.filter((t) => t < at - 25 * MINUTE).pop();
  const next = starts.find((t) => t > at);

  const seekFromPointer = (event: React.PointerEvent) => {
    const box = chart.current?.getBoundingClientRect();
    if (!box) return;
    setPlaying(false);
    seek(from + ((event.clientX - box.left) / box.width) * (to - from));
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    const jump = event.shiftKey ? 60 * MINUTE : 15 * MINUTE;
    const actions: Record<string, () => void> = {
      ArrowLeft: () => seek(at - jump),
      ArrowRight: () => seek(at + jump),
      Home: () => seek(from),
      End: () => seek(to),
      ' ': togglePlay,
    };
    const action = actions[event.key];
    if (!action) return;
    event.preventDefault();
    if (event.key !== ' ') setPlaying(false);
    action();
  };

  const clock = isSameDay(at, to) ? format(at, 'HH:mm') : format(at, 'EEE d MMM, HH:mm');
  const position = ((at - from) / (to - from)) * 100;
  const ticks = useMemo(() => {
    const every = range === '24h' ? 3 : range === '3d' ? 12 : 24;
    const first = new Date(from);
    first.setHours(Math.ceil((first.getHours() + 1) / every) * every, 0, 0, 0);
    const out: { t: number; label: string }[] = [];
    for (let t = first.getTime(); t < to; t += every * 60 * MINUTE) {
      const share = (t - from) / (to - from);
      if (share > 0.03 && share < 0.97) out.push({ t, label: format(t, range === '24h' ? 'HH:mm' : range === '3d' ? 'EEE HH:mm' : 'EEE d') });
    }
    return out;
  }, [from, to, range]);

  if (!rows.length) {
    return (
      <div className="px-4 py-24 text-center sm:px-8">
        <h1 className="text-3xl font-semibold">Nothing to watch yet</h1>
        <p className="mt-3 text-muted-foreground">Add a monitor and it will appear here after its first check.</p>
      </div>
    );
  }

  return (
    <div className="px-4 pb-10 pt-6 sm:px-8">
      <div className="mb-6 flex flex-col gap-4 lg:min-h-28 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <p className="text-sm text-muted-foreground tabular-nums">
            {scrubbed === null ? `Now, ${format(to, 'HH:mm')}` : `${clock}, ${formatDuration(to - at)} ago`}
          </p>
          <h1
            className="mt-1 max-w-3xl text-balance text-3xl font-semibold leading-[1.15] sm:text-4xl"
            aria-live={playing ? 'off' : 'polite'}
          >
            {reading.text}
          </h1>
          {note}
        </div>
        <div className="flex shrink-0 items-center gap-1" role="group" aria-label="Time range">
          {(['24h', '3d', '7d'] as const).map((option) => (
            <Button key={option} size="sm" variant={range === option ? 'secondary' : 'ghost'} aria-pressed={range === option} onClick={() => onRange(option)}>
              {option === '24h' ? '24 hours' : option === '3d' ? '3 days' : '7 days'}
            </Button>
          ))}
        </div>
      </div>

      <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0">
          <div className="mb-3 flex flex-wrap items-center gap-1.5">
            <Button size="sm" onClick={togglePlay} aria-label={playing ? 'Pause playback' : 'Play from here'}>
              {playing ? <Pause className="size-4" /> : <Play className="size-4" />}
              {playing ? 'Pause' : 'Play'}
            </Button>
            <Button size="sm" variant="ghost" disabled={previous === undefined} onClick={() => previous !== undefined && openIncident(previous, false)}>
              <ChevronLeft className="size-4" /> Previous incident
            </Button>
            <Button size="sm" variant="ghost" disabled={next === undefined} onClick={() => next !== undefined && openIncident(next, false)}>
              Next incident <ChevronRight className="size-4" />
            </Button>
            {scrubbed !== null && (
              <Button size="sm" variant="ghost" onClick={() => { setPlaying(false); setPinned(null); setScrubbed(null); }}>
                Back to now
              </Button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-[168px_minmax(0,1fr)]">
            <div className="hidden sm:block" />
            <div className="relative h-6 text-xs text-muted-foreground tabular-nums">
              {ticks.map(({ t, label }) => (
                <span key={t} className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `${((t - from) / (to - from)) * 100}%` }}>
                  {label}
                </span>
              ))}
            </div>

            <ul className="hidden border-t border-border sm:block">
              {rows.map(({ service, depth }) => {
                const status = serviceStatus(service, settled);
                const cell = collapse(service.buckets, settled - Math.max(15 * MINUTE, service.intervalMs), settled + 1);
                const p50 = quantile(cell.b, 0.5);
                return (
                  <li key={service.id} className="border-b border-border" style={{ height: STRIP_HEIGHT + 1 }}>
                    <button
                      type="button"
                      onClick={() => setPinned(pinned === service.id ? null : service.id)}
                      aria-pressed={focusId === service.id}
                      className={`flex h-full w-full flex-col justify-center pr-3 text-left transition-opacity ${related.has(service.id) ? '' : 'opacity-50 hover:opacity-100'}`}
                      style={{ paddingLeft: Math.min(depth, 3) * 14 }}
                    >
                      <span className={`truncate text-sm ${focusId === service.id ? 'font-semibold' : ''}`}>{service.name}</span>
                      <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                        <span className="size-1.5 rounded-full" style={{ background: statusColor(status, reading.diagnoses.has(service.id)) }} />
                        {status === 'UP' && p50 !== null ? formatMs(p50) : STATUS_WORD[status]}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>

            <div
              ref={chart}
              role="slider"
              tabIndex={0}
              aria-label="Moment being inspected"
              aria-valuemin={from}
              aria-valuemax={to}
              aria-valuenow={Math.round(at)}
              aria-valuetext={`${clock}. ${reading.text}`}
              onKeyDown={onKeyDown}
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture(event.pointerId);
                seekFromPointer(event);
              }}
              onPointerMove={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) seekFromPointer(event);
              }}
              className="relative cursor-ew-resize touch-pan-y select-none border-t border-border outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {rows.map(({ service }) => (
                <div key={service.id} className={`border-b border-border transition-opacity ${related.has(service.id) ? '' : 'opacity-40'}`}>
                  <p className="pt-2 text-xs sm:hidden">{service.name}</p>
                  <Strip service={service} from={from} to={to} grain={DRAW_GRAIN[range]} height={STRIP_HEIGHT} scale={jobScales.get(service.id) ?? scale} deploys={deploys.get(service.id)} theme={resolvedTheme ?? 'light'} />
                </div>
              ))}
              <div className="pointer-events-none absolute right-0 top-0 hidden text-[11px] leading-none text-muted-foreground sm:block" aria-hidden="true">
                {scale.ticks.map((tick) => (
                  <span key={tick} className="absolute right-0 whitespace-nowrap bg-background pl-1.5" style={{ top: yOf(tick, STRIP_HEIGHT, scale) - 5 }}>
                    {formatMs(tick).replace('.0', '')}
                  </span>
                ))}
              </div>
              <div className="pointer-events-none absolute inset-y-0 w-px bg-foreground" style={{ left: `${position}%` }} aria-hidden="true">
                <span className="absolute -left-[3.5px] -top-1 size-2 rounded-full bg-foreground" />
              </div>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1.5 text-xs text-muted-foreground sm:pl-[168px]">
            <Key color="var(--foreground)">Each line is a region. Higher is slower</Key>
            <Key color="var(--signal-slow)">Slower than that region usually is</Key>
            <Key color="var(--signal-down)">Down, or failing from some regions</Key>
            {deploys.size > 0 && <span className="flex items-center gap-1.5"><span aria-hidden="true">▾</span>A deploy</span>}
          </div>

          {stories.length > 0 && (
            <div className="mt-8">
              <h2 className="text-sm font-semibold">Incidents in this period</h2>
              <ul className="mt-2 divide-y divide-border border-y border-border">
                {stories.slice(0, 10).map(({ incident, diagnosis, dragged }) => (
                  <li key={incident.id} className="flex items-start gap-4 py-2.5 text-sm">
                    <span className="w-28 shrink-0 pt-1.5 text-muted-foreground tabular-nums">{format(incident.startedAt, 'EEE d, HH:mm')}</span>
                    <span className="min-w-0 flex-1 pt-1.5">
                      <span className="font-medium">{fleet.services.find((s) => s.id === incident.serviceId)?.name}</span>
                      <span className="text-muted-foreground">
                        {' '}{incident.resolvedAt ? `was down for ${formatDuration(incident.resolvedAt - incident.startedAt)}` : 'is still down'}
                        {dragged.length ? ` and took down ${joinNames(dragged)}` : ''}
                        {diagnosis ? `. ${diagnosis.hypotheses[0].title}.` : '.'}
                      </span>
                    </span>
                    <Button size="sm" variant="ghost" onClick={() => openIncident(incident.startedAt, true)}>
                      <Play className="size-3.5" /> Replay
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <aside className="xl:border-l xl:border-border xl:pl-8">
          {focus && (
            <DiagnosisPanel
              fleet={fleet}
              service={focus}
              diagnosis={reading.diagnoses.get(focus.id) ?? null}
              at={settled}
              monitorLinks={monitorLinks}
              onSelect={setPinned}
            />
          )}
        </aside>
      </div>
    </div>
  );
}

function Key({ color, children }: { color: string; children: React.ReactNode }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="h-2 w-3" style={{ background: color }} aria-hidden="true" />
      {children}
    </span>
  );
}

