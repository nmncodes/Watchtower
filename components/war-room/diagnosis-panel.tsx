'use client';

import { useState } from 'react';
import { ArrowUpRight, Check, Copy, Minus } from 'lucide-react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  budgetStatus,
  collapse,
  formatDuration,
  formatMs,
  formatUptime,
  latencyShift,
  postmortem,
  quantile,
  serviceStatus,
  summarize,
  troubleRun,
  upstreamOf,
  usualCell,
  watchedUntil,
  DAY,
  HOUR,
  type Diagnosis,
  type Fleet,
  type Hypothesis,
  type Service,
} from '@/lib/engine';

export const STATUS_WORD = { UP: 'Up', DEGRADED: 'Degraded', DOWN: 'Down', UNKNOWN: 'Not being checked' } as const;

export function statusColor(status: keyof typeof STATUS_WORD, slow = false): string {
  if (status === 'DOWN') return 'var(--signal-down)';
  if (status === 'DEGRADED' || (status === 'UP' && slow)) return 'var(--signal-slow)';
  if (status === 'UNKNOWN') return 'var(--muted-foreground)';
  return 'var(--signal-up)';
}

function Cause({ hypothesis, lead }: { hypothesis: Hypothesis; lead: boolean }) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <p className={lead ? 'text-base font-semibold leading-snug' : 'text-sm text-muted-foreground'}>{hypothesis.title}</p>
        <span className="shrink-0 text-sm tabular-nums text-muted-foreground">{hypothesis.share > 0.99 ? '>99' : Math.round(hypothesis.share * 100)}%</span>
      </div>
      <div className="mt-1.5 h-1 bg-muted" aria-hidden="true">
        <div className={lead ? 'h-full bg-foreground' : 'h-full bg-muted-foreground/50'} style={{ width: `${hypothesis.share * 100}%` }} />
      </div>
    </div>
  );
}

export function CauseList({ diagnosis }: { diagnosis: Diagnosis }) {
  const [lead, ...rest] = diagnosis.hypotheses;
  const others = rest.filter((h) => h.share >= 0.02).slice(0, 2);
  return (
    <div className="space-y-4">
      <Cause hypothesis={lead} lead />
      <ul className="space-y-2">
        {lead.evidence.map((e) => (
          <li key={e.text} className="flex gap-2 text-sm leading-snug">
            {e.weight > 0 ? (
              <Check className="mt-0.5 size-3.5 shrink-0" aria-label="Supports this" />
            ) : (
              <Minus className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-label="Argues against this" />
            )}
            <span className={e.weight > 0 ? '' : 'text-muted-foreground'}>{e.text}</span>
          </li>
        ))}
      </ul>
      {others.map((h) => (
        <Cause key={h.kind} hypothesis={h} lead={false} />
      ))}
      {diagnosis.nextSteps.length > 0 && (
        <div>
          <h4 className="text-sm font-semibold">What to do</h4>
          <ul className="mt-1.5 space-y-1 text-sm leading-snug">
            {diagnosis.nextSteps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

interface PanelProps {
  fleet: Fleet;
  service: Service;
  diagnosis: Diagnosis | null;
  at: number;
  monitorLinks: boolean;
  onSelect: (id: string) => void;
}

export function DiagnosisPanel({ fleet, service, diagnosis, at, monitorLinks, onSelect }: PanelProps) {
  const [copied, setCopied] = useState(false);
  const status = serviceStatus(service, at);
  const run = troubleRun(service, at);
  const until = watchedUntil(service, at);
  const budget = budgetStatus(service.intervals, service.sloTarget, at, until);
  const month = summarize(service.intervals, at - 30 * DAY, at, until);
  const recentMs = Math.max(HOUR, 4 * service.intervalMs);
  const regions = [...new Set(service.buckets.flatMap((b) => Object.keys(b.regions)))].sort();
  const deploys = (fleet.deploys ?? []).filter((d) => d.serviceId === service.id && d.at <= at && d.at > at - 2 * DAY).slice(-3).reverse();
  const incident = fleet.incidents.findLast((i) => i.serviceId === service.id && i.startedAt <= at);
  const needs = upstreamOf(fleet.services, service.id).filter((s) => service.dependsOn.includes(s.id));

  const copyPostmortem = async () => {
    if (!incident) return;
    try {
      await navigator.clipboard.writeText(postmortem(fleet, incident));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('Your browser blocked the clipboard. Allow it for this site and try again.');
    }
  };

  return (
    <section aria-label={`${service.name} at the selected time`} className="space-y-7">
      <header>
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-xl font-semibold leading-tight">{service.name}</h2>
          {monitorLinks && (
            <Link href={`/dashboard/monitors/${service.id}`} className="mt-0.5 flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
              Open <ArrowUpRight className="size-3.5" />
            </Link>
          )}
        </div>
        <p className="mt-1 flex items-center gap-2 text-sm">
          <span className="size-2 rounded-full" style={{ background: statusColor(status, diagnosis !== null) }} />
          {STATUS_WORD[status]}
          {run && at > run.onset ? ` for ${formatDuration(at - run.onset)}` : ''}
          {!run && diagnosis?.mode === 'slow' ? ', slower than usual' : ''}
          {!run && diagnosis?.mode === 'partial' ? ', but not from everywhere' : ''}
        </p>
        {needs.length > 0 && (
          <p className="mt-2 text-sm text-muted-foreground">
            Depends on{' '}
            {needs.map((s, i) => (
              <span key={s.id}>
                {i > 0 && ', '}
                <button type="button" onClick={() => onSelect(s.id)} className="underline decoration-border underline-offset-4 hover:text-foreground">
                  {s.name}
                </button>
              </span>
            ))}
          </p>
        )}
      </header>

      {diagnosis && (
        <div>
          <h3 className="mb-3 text-sm font-semibold text-muted-foreground">Likely cause</h3>
          <CauseList diagnosis={diagnosis} />
        </div>
      )}

      {deploys.length > 0 && (
        <div>
          <h3 className="mb-2 text-sm font-semibold text-muted-foreground">Recent deploys</h3>
          <ul className="space-y-1 text-sm tabular-nums">
            {deploys.map((d) => (
              <li key={d.id} className="flex justify-between gap-3">
                <span className="font-medium">{d.version}</span>
                <span className="text-muted-foreground">{at - d.at < 60_000 ? 'just now' : `${formatDuration(at - d.at)} earlier`}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div>
        <h3 className="mb-2 text-sm font-semibold text-muted-foreground">{service.kind === 'HEARTBEAT' ? 'Run time' : 'By region, last hour'}</h3>
        <table className="w-full text-sm tabular-nums">
          <thead className="sr-only">
            <tr><th>Region</th><th>Response time</th><th>Compared with usual</th></tr>
          </thead>
          <tbody>
            {regions.map((name) => {
              const cell = collapse(service.buckets, at - recentMs, at + 1, name);
              const usual = quantile(usualCell(service, at - recentMs, name).b, 0.5);
              const slow = latencyShift(service, at, name)?.significant;
              const p50 = quantile(cell.b, 0.5);
              return (
                <tr key={name} className="border-t border-border/60">
                  <td className="py-1.5">{name}</td>
                  <td className="py-1.5 text-right font-medium" style={slow ? { color: 'var(--signal-slow-text)' } : undefined}>
                    {p50 !== null ? formatMs(p50) : cell.n ? 'No answer' : 'Not asked'}
                  </td>
                  <td className="w-32 py-1.5 text-right text-muted-foreground">
                    {cell.d > 0 ? (
                      <span style={{ color: 'var(--signal-down)' }}>{cell.d} of {cell.n} failed</span>
                    ) : usual ? (
                      `usually ${formatMs(usual)}`
                    ) : (
                      ''
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div>
        <h3 className="mb-2 text-sm font-semibold text-muted-foreground">Error budget</h3>
        <p className="text-sm">
          {budget.remaining >= 0 ? (
            <>
              <span className="font-medium">{Math.round(budget.remaining * 100)}% left</span> of the {formatDuration(budget.allowedMs)} a {service.sloTarget}% target allows in 30 days
            </>
          ) : (
            <>
              <span className="font-medium" style={{ color: 'var(--signal-down)' }}>Overspent by {formatDuration(-budget.remaining * budget.allowedMs)}</span>. A {service.sloTarget}% target allows {formatDuration(budget.allowedMs)} in 30 days
            </>
          )}
        </p>
        <div className="mt-2 h-1.5 bg-muted" aria-hidden="true">
          <div
            className="h-full"
            style={{
              width: `${Math.max(0, Math.min(1, budget.remaining)) * 100}%`,
              background: budget.remaining < 0.25 ? 'var(--signal-slow)' : 'var(--foreground)',
            }}
          />
        </div>
        <p className="mt-2 text-sm text-muted-foreground">
          {formatUptime(month.ratio)} uptime{budget.exhaustsAt ? `. At this rate the budget runs out in ${formatDuration(budget.exhaustsAt - at)}.` : ''}
        </p>
      </div>

      {incident && (
        <Button variant="outline" className="w-full" onClick={copyPostmortem}>
          {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
          {copied ? 'Postmortem copied' : 'Copy postmortem draft'}
        </Button>
      )}
    </section>
  );
}
