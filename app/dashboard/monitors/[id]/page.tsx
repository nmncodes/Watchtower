'use client';

import { useState, useEffect, useMemo, useCallback } from 'react';
import { useParams } from 'next/navigation';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  ArrowLeft, TrendingUp, AlertCircle, Loader2, Play, Pause, RefreshCw, Info,
  Clock, ArrowDown, ArrowUp, Minus,
} from 'lucide-react';
import Link from 'next/link';
import {
  ComposedChart, Area, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
} from 'recharts';
import { formatDistanceToNow, format } from 'date-fns';
import { toast } from 'sonner';
import { describeInterval, HeartbeatSetup } from '@/components/heartbeat-setup';
import { UptimeBar, type UptimeSlot } from '@/components/uptime-bar';
import { CauseList } from '@/components/war-room/diagnosis-panel';
import { formatDuration, formatMs, formatUptime, type BudgetStatus, type Diagnosis, type UptimeSummary } from '@/lib/engine';

interface Check {
  id: string;
  status: string;
  responseTime: number;
  code: number | null;
  redirectStatus?: number | null;
  finalUrl?: string | null;
  createdAt: string;
  regionResults?: RegionResult[];
}

interface RegionResult {
  region: string;
  status: string;
  responseTime: number;
  code: number | null;
  redirectStatus?: number | null;
  finalUrl?: string | null;
  errorType?: string;
  createdAt?: string;
}

interface IncidentTimeline {
  id: string;
  status: string;
  message: string;
  createdAt: string;
}

interface Incident {
  id: string;
  status: string;
  summary: string | null;
  startedAt: string;
  resolvedAt: string | null;
  timeline: IncidentTimeline[];
}

interface Monitor {
  id: string;
  name: string;
  url: string;
  status: string;
  interval: number;
  region: string;
  lastCheckAt: string | null;
  createdAt: string;
  checks: Check[];
  incidents: Incident[];
  kind: 'HTTP' | 'HEARTBEAT';
  heartbeatToken: string | null;
  graceSeconds: number;
  expectBody: string | null;
}

interface Telemetry {
  uptime: UptimeSummary;
  slots: UptimeSlot[];
  latency: { p50: number | null; p95: number | null; p99: number | null; samples: number };
  series: { t: number; p50: number | null; p95: number | null; failed: number; probes: number }[];
  regions: { name: string; probes: number; failed: number; p50: number | null; usual: number | null; slow: boolean }[];
  phases: { name: string; ms: number }[] | null;
  budget: BudgetStatus | null;
  latencyObjectiveMs: number | null;
  tlsExpiresAt: number | null;
  diagnosis: Diagnosis | null;
  deploys: { id: string; at: number; version: string; url: string | null }[];
}

type TimeRange = '24h' | '7d' | '30d' | '90d';

const RANGE_LABEL: Record<TimeRange, string> = {
  '24h': '24 hours ago', '7d': '7 days ago', '30d': '30 days ago', '90d': '90 days ago',
};

const PHASE_LABEL: Record<string, string> = {
  dns: 'DNS lookup', tcp: 'Connect', tls: 'TLS handshake', ttfb: 'Waiting for server', download: 'Download',
};

export default function MonitorDetailPage() {
  const params = useParams<{ id: string }>();
  const [monitor, setMonitor] = useState<Monitor | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [timeRange, setTimeRange] = useState<TimeRange>('24h');
  const [checking, setChecking] = useState(false);
  const [telemetry, setTelemetry] = useState<Telemetry | null>(null);

  const fetchMonitor = useCallback((range: TimeRange) => {
    const read = (path: string) =>
      fetch(path).then((res) => {
        if (!res.ok) throw new Error('Monitor not found');
        return res.json();
      });
    Promise.all([
      read(`/api/monitors/${params.id}?range=${range}`),
      read(`/api/monitors/${params.id}/telemetry?range=${range}`),
    ])
      .then(([monitorData, telemetryData]) => {
        setMonitor(monitorData);
        setTelemetry(telemetryData);
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [params.id]);

  useEffect(() => {
    fetchMonitor(timeRange);

    // Auto-refresh based on monitor interval (or every 15s as fallback)
    const pollMs = monitor?.interval ? Math.max(monitor.interval * 1000, 30_000) : 30_000;
    const interval = setInterval(() => { if (!document.hidden) fetchMonitor(timeRange); }, pollMs);
    return () => clearInterval(interval);
  }, [params.id, timeRange, fetchMonitor, monitor?.interval]);

  const handleCheckNow = async () => {
    setChecking(true);
    try {
      const res = await fetch(`/api/monitors/${params.id}/check`, { method: 'POST' });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Check failed');
      }
      toast.success('Check completed');
      fetchMonitor(timeRange);
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setChecking(false);
    }
  };

  const handleTogglePause = async () => {
    if (!monitor) return;
    const newStatus = monitor.status === 'PAUSED' ? 'UP' : 'PAUSED';
    try {
      const res = await fetch(`/api/monitors/${params.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: newStatus }),
      });
      if (!res.ok) throw new Error('Failed to update status');
      toast.success(newStatus === 'PAUSED' ? 'Monitor paused' : 'Monitor resumed');
      fetchMonitor(timeRange);
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  const chartData = useMemo(() => {
    const fmt = timeRange === '24h' ? 'HH:mm' : timeRange === '7d' ? 'EEE HH:mm' : 'MMM dd';
    return (telemetry?.series ?? []).map((point) => ({
      time: format(point.t, fmt),
      p50: point.p50 === null ? null : Math.round(point.p50),
      p95: point.p95 === null ? null : Math.round(point.p95),
    }));
  }, [telemetry, timeRange]);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (error || !monitor || !telemetry) {
    return (
      <div className="p-8 text-center">
        <p className="text-destructive text-lg font-medium mb-4">{error ?? 'Monitor not found'}</p>
        <Link href="/dashboard/monitors">
          <Button variant="outline">Back to Monitors</Button>
        </Link>
      </div>
    );
  }

  const isJob = monitor.kind === 'HEARTBEAT';
  const statusLabel = monitor.status.toLowerCase();
  const statusColor = statusLabel === 'up' ? 'bg-green-600' : statusLabel === 'down' ? 'bg-red-600' : statusLabel === 'degraded' ? 'bg-yellow-600' : 'bg-gray-400';

  return (
    <div className="p-4 sm:p-6 lg:p-8">

      <div className="mb-8">
        <Link href="/dashboard/monitors">
          <Button variant="ghost" size="sm" className="gap-2 mb-4">
            <ArrowLeft className="w-4 h-4" />
            Back to Monitors
          </Button>
        </Link>
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <div className="flex items-center gap-3 mb-1">
              <div className={`w-3 h-3 rounded-full ${statusColor}`} />
              <h1 className="text-3xl font-bold">{monitor.name}</h1>
            </div>
            <p className="text-muted-foreground">{isJob ? `Cron job, ${describeInterval(monitor.interval).toLowerCase()}` : monitor.url}</p>
          </div>
          <div className="flex gap-2">
            {!isJob && <Button
              size="sm"
              variant="outline"
              className="gap-2"
              onClick={handleCheckNow}
              disabled={checking || monitor.status === 'PAUSED'}
            >
              {checking ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
              Check Now
            </Button>}
            <Button
              size="sm"
              variant={monitor.status === 'PAUSED' ? 'default' : 'outline'}
              className="gap-2"
              onClick={handleTogglePause}
            >
              {monitor.status === 'PAUSED' ? (
                <><Play className="w-4 h-4" /> Resume</>
              ) : (
                <><Pause className="w-4 h-4" /> Pause</>
              )}
            </Button>
          </div>
        </div>
      </div>

      {isJob && monitor.heartbeatToken ? (
        <details className="mb-6 rounded-xl border border-border bg-card p-5" open={!monitor.lastCheckAt}>
          <summary className="cursor-pointer font-medium">{monitor.lastCheckAt ? 'How this job is connected' : 'Waiting for the first ping. Connect your job:'}</summary>
          <div className="mt-4 max-w-2xl"><HeartbeatSetup token={monitor.heartbeatToken} /></div>
        </details>
      ) : (
      <Alert className="mb-6">
        <Info className="h-4 w-4" />
        <AlertTitle>Reachability can vary by network</AlertTitle>
        <AlertDescription>
          <p>
            Watchtower checks this URL from its probe regions. Your ISP, DNS provider, or local
            network can block or reroute domains, so a site might fail to load for you even when it
            shows as UP here.
          </p>
        </AlertDescription>
      </Alert>
      )}


      {telemetry.diagnosis && (
        <Card className="p-6 mb-6">
          <h2 className="text-sm font-medium text-muted-foreground mb-3">
            {telemetry.diagnosis.mode === 'failing' ? 'Why it is failing' : telemetry.diagnosis.mode === 'partial' ? 'Some regions cannot reach it' : 'Why it is slow'}
          </h2>
          <div className="max-w-2xl"><CauseList diagnosis={telemetry.diagnosis} /></div>
        </Card>
      )}

      <Card className="p-6 mb-6">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-medium text-muted-foreground">Uptime</h2>
          <span className="text-2xl font-bold tabular-nums">{formatUptime(telemetry.uptime.ratio)}</span>
        </div>
        <UptimeBar
          slots={telemetry.slots}
          unit={timeRange === '90d' ? 'day' : 'time'}
          label={`Uptime since ${RANGE_LABEL[timeRange]}: ${formatUptime(telemetry.uptime.ratio)}`}
        />
        <div className="flex justify-between mt-1 text-xs text-muted-foreground">
          <span>{RANGE_LABEL[timeRange]}</span>
          <span>
            {telemetry.uptime.downMs > 0 ? `Down for ${formatDuration(telemetry.uptime.downMs)}` : telemetry.uptime.ratio === null ? '' : 'No downtime'}
            {telemetry.uptime.unknownMs > 0 ? `, not checked for ${formatDuration(telemetry.uptime.unknownMs)}` : ''}
          </span>
          <span>Now</span>
        </div>
      </Card>

      <div className="grid grid-cols-2 lg:grid-cols-6 gap-4 mb-6">
        <Card className="p-4">
          <p className="text-xs text-muted-foreground mb-1">Status</p>
          <div className="flex items-center gap-2">
            <div className={`w-2.5 h-2.5 rounded-full ${statusColor}`} />
            <p className="text-lg font-bold capitalize">{statusLabel}</p>
          </div>
        </Card>
        <Card className="p-4">
          <p className="text-xs text-muted-foreground mb-1">{isJob ? 'Usually takes' : 'Typical response'}</p>
          <p className="text-lg font-bold tabular-nums">{formatMs(telemetry.latency.p50)}</p>
        </Card>
        <Card className="p-4">
          <p className="text-xs text-muted-foreground mb-1">95% are faster than</p>
          <p className="text-lg font-bold tabular-nums">{formatMs(telemetry.latency.p95)}</p>
        </Card>
        <Card className="p-4">
          <p className="text-xs text-muted-foreground mb-1">99% are faster than</p>
          <p className="text-lg font-bold tabular-nums">{formatMs(telemetry.latency.p99)}</p>
        </Card>
        <Card className="p-4">
          <p className="text-xs text-muted-foreground mb-1">Error budget left</p>
          <p className="text-lg font-bold tabular-nums" style={telemetry.budget && telemetry.budget.remaining < 0 ? { color: 'var(--signal-down)' } : undefined}>
            {telemetry.budget ? (telemetry.budget.remaining < 0 ? 'Overspent' : `${Math.round(telemetry.budget.remaining * 100)}%`) : 'No data'}
          </p>
        </Card>
        <Card className="p-4">
          <p className="text-xs text-muted-foreground mb-1">{isJob ? 'Last heard from' : 'Last check'}</p>
          <p className="text-sm font-bold">
            {monitor.lastCheckAt
              ? formatDistanceToNow(new Date(monitor.lastCheckAt), { addSuffix: true })
              : 'Never'}
          </p>
        </Card>
      </div>

      <div className="grid lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 space-y-6">

          <Card className="p-6">
            <div className="flex items-center justify-between mb-6">
              <h2 className="font-semibold flex items-center gap-2">
                <TrendingUp className="w-5 h-5" />
                {isJob ? 'How long it takes' : 'Response Time'}
              </h2>
              <div className="flex gap-1">
                {(['24h', '7d', '30d', '90d'] as TimeRange[]).map((r) => (
                  <Button
                    key={r}
                    size="sm"
                    variant={timeRange === r ? 'default' : 'ghost'}
                    onClick={() => setTimeRange(r)}
                    className="text-xs px-3"
                  >
                    {r}
                  </Button>
                ))}
              </div>
            </div>
            {chartData.length > 1 ? (
              <>
                <ResponsiveContainer width="100%" height={300}>
                  <ComposedChart data={chartData}>
                    <CartesianGrid stroke="var(--border)" vertical={false} />
                    <XAxis dataKey="time" stroke="var(--muted-foreground)" fontSize={11} interval="preserveStartEnd" minTickGap={40} />
                    <YAxis stroke="var(--muted-foreground)" fontSize={11} tickFormatter={(v) => formatMs(v).replace(' ', '\u00a0')} width={60} />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: 'var(--card)',
                        border: '1px solid var(--border)',
                        borderRadius: '0.5rem',
                        fontSize: '0.875rem',
                      }}
                      labelStyle={{ color: 'var(--foreground)' }}
                      itemStyle={{ color: 'var(--foreground)' }}
                      formatter={(value: number, name: string) => [formatMs(value), name === 'p95' ? 'Slowest 5% start at' : 'Typical']}
                    />
                    <Area type="monotone" dataKey="p95" stroke="var(--muted-foreground)" strokeOpacity={0.6} strokeWidth={1} fill="var(--muted-foreground)" fillOpacity={0.12} dot={false} isAnimationActive={false} />
                    <Line type="monotone" dataKey="p50" stroke="var(--foreground)" strokeWidth={2} dot={false} isAnimationActive={false} />
                  </ComposedChart>
                </ResponsiveContainer>
                <div className="flex gap-5 mt-3 text-xs text-muted-foreground">
                  <span className="flex items-center gap-1.5"><span className="h-0.5 w-4 bg-foreground" />Typical (median)</span>
                  <span className="flex items-center gap-1.5"><span className="h-2 w-4 border-t border-muted-foreground bg-muted-foreground/15" />95th percentile</span>
                </div>
              </>
            ) : (
              <p className="text-sm text-muted-foreground text-center py-12">
                The chart appears after a few checks.
              </p>
            )}
          </Card>

          {monitor.checks.length > 0 && (
            <Card className="p-6">
              <h2 className="font-semibold mb-4 flex items-center gap-2">
                <Clock className="w-5 h-5" />
                Status changes and failed checks
              </h2>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border text-muted-foreground">
                      <th className="text-left py-2 font-medium">Time</th>
                      <th className="text-left py-2 font-medium">Status</th>
                      <th className="text-right py-2 font-medium">Response</th>
                      <th className="text-right py-2 font-medium">HTTP Code</th>
                    </tr>
                  </thead>
                  <tbody>
                    {monitor.checks.slice(0, 20).map((check) => (
                      <tr key={check.id} className="border-b border-border/50 hover:bg-muted/30">
                        <td className="py-2">{format(new Date(check.createdAt), 'MMM dd, HH:mm:ss')}</td>
                        <td className="py-2">
                          <span className={`inline-flex items-center gap-1.5 text-xs font-medium px-2 py-0.5 rounded-full ${
                            check.status === 'UP' ? 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-400' :
                            check.status === 'DOWN' ? 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400' :
                            'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-400'
                          }`}>
                            {check.status === 'UP' ? <ArrowUp className="w-3 h-3" /> : check.status === 'DOWN' ? <ArrowDown className="w-3 h-3" /> : <Minus className="w-3 h-3" />}
                            {check.status}
                          </span>
                        </td>
                        <td className="py-2 text-right font-mono">{check.responseTime}ms</td>
                        <td className="py-2 text-right font-mono text-muted-foreground">
                          {check.redirectStatus ? `${check.redirectStatus} -> ${check.code ?? '—'}` : check.code ?? '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {monitor.checks.length > 20 && (
                <p className="text-xs text-muted-foreground text-center mt-3">
                  Showing the latest 20 of {monitor.checks.length}
                </p>
              )}
            </Card>
          )}
        </div>


        <div className="space-y-6">

          <Card className="p-6">
            <h3 className="font-semibold mb-4">Monitor Details</h3>
            <div className="space-y-3 text-sm">
              <div className="flex justify-between">
                <span className="text-muted-foreground">{isJob ? 'Should run' : 'Checked'}</span>
                <span className="font-medium">{describeInterval(monitor.interval)}</span>
              </div>
              {isJob && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Alert if late by</span>
                  <span className="font-medium">{formatDuration(monitor.graceSeconds * 1000)}</span>
                </div>
              )}
              {monitor.expectBody && (
                <div className="flex justify-between gap-4">
                  <span className="text-muted-foreground">Must contain</span>
                  <span className="truncate font-medium">{monitor.expectBody}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-muted-foreground">Availability target</span>
                <span className="font-medium">{telemetry.budget?.target ?? 99.9}%</span>
              </div>
              {telemetry.latencyObjectiveMs && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Response target</span>
                  <span className="font-medium">95% under {formatMs(telemetry.latencyObjectiveMs)}</span>
                </div>
              )}
              {telemetry.tlsExpiresAt && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Certificate</span>
                  <span className="font-medium" style={telemetry.tlsExpiresAt - Date.now() < 14 * 86_400_000 ? { color: 'var(--signal-down)' } : undefined}>
                    {telemetry.tlsExpiresAt < Date.now() ? 'Expired' : 'Expires'} {formatDistanceToNow(telemetry.tlsExpiresAt, { addSuffix: true })}
                  </span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-muted-foreground">Created</span>
                <span className="font-medium">{format(new Date(monitor.createdAt), 'MMM dd, yyyy')}</span>
              </div>
            </div>
          </Card>

          {!isJob && telemetry.regions.length > 0 && (
            <Card className="p-6">
              <h3 className="font-semibold mb-4">By region, last hour</h3>
              <table className="w-full text-sm tabular-nums">
                <thead className="sr-only"><tr><th>Region</th><th>Response time</th><th>Compared with usual</th></tr></thead>
                <tbody>
                  {telemetry.regions.map((region) => (
                    <tr key={region.name} className="border-t border-border/60 first:border-0">
                      <td className="py-2">{region.name}</td>
                      <td className="py-2 text-right font-medium" style={region.slow ? { color: 'var(--signal-slow-text)' } : undefined}>
                        {region.p50 !== null ? formatMs(region.p50) : region.probes ? 'No answer' : 'Not asked'}
                      </td>
                      <td className="py-2 pl-3 text-right text-muted-foreground">
                        {region.failed > 0
                          ? <span style={{ color: 'var(--signal-down)' }}>{region.failed} of {region.probes} failed</span>
                          : region.usual ? `usually ${formatMs(region.usual)}` : ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}

          {telemetry.phases && (
            <Card className="p-6">
              <h3 className="font-semibold mb-4">Where the time goes</h3>
              <ul className="space-y-2.5 text-sm">
                {telemetry.phases.map((phase) => {
                  const longest = Math.max(...telemetry.phases!.map((ph) => ph.ms), 1);
                  return (
                    <li key={phase.name}>
                      <div className="flex justify-between tabular-nums"><span>{PHASE_LABEL[phase.name]}</span><span className="text-muted-foreground">{phase.ms} ms</span></div>
                      <div className="mt-1 h-1.5 bg-muted" aria-hidden="true"><div className="h-full bg-foreground" style={{ width: `${(phase.ms / longest) * 100}%` }} /></div>
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}

          {telemetry.deploys.length > 0 && (
            <Card className="p-6">
              <h3 className="font-semibold mb-4">Deploys</h3>
              <ul className="space-y-2 text-sm">
                {telemetry.deploys.map((d) => (
                  <li key={d.id} className="flex justify-between gap-4">
                    {d.url ? <a href={d.url} target="_blank" rel="noreferrer" className="truncate font-medium underline underline-offset-4">{d.version}</a> : <span className="truncate font-medium">{d.version}</span>}
                    <span className="shrink-0 text-muted-foreground">{formatDistanceToNow(d.at, { addSuffix: true })}</span>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          <Card className="p-6">
            <h2 className="font-semibold mb-4 flex items-center gap-2">
              <AlertCircle className="w-5 h-5" />
              Recent Incidents
            </h2>
            {monitor.incidents.length === 0 ? (
              <p className="text-sm text-muted-foreground text-center py-8">No incidents recorded</p>
            ) : (
              <div className="space-y-3">
                {monitor.incidents.map((incident) => (
                  <div key={incident.id} className="pb-3 border-b border-border last:border-0">
                    <div className="flex items-start gap-3">
                      <div
                        className={`w-2 h-2 rounded-full mt-1.5 shrink-0 ${
                          incident.status === 'RESOLVED' ? 'bg-green-600' : 'bg-red-600'
                        }`}
                      />
                      <div className="flex-1 min-w-0">
                        <p className="font-medium text-sm truncate">{incident.summary ?? `Incident ${incident.id.slice(0, 8)}`}</p>
                        <p className="text-xs text-muted-foreground capitalize">
                          {incident.status.toLowerCase()} &middot;{' '}
                          {formatDistanceToNow(new Date(incident.startedAt), { addSuffix: true })}
                        </p>
                        {incident.resolvedAt && (
                          <p className="text-xs text-green-600 mt-0.5">
                            Resolved {formatDistanceToNow(new Date(incident.resolvedAt), { addSuffix: true })}
                          </p>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
