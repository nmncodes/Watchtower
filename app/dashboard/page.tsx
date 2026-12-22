'use client';

import { useState, useEffect, useMemo } from 'react';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Activity, CheckCircle2, AlertCircle, ArrowRight, Plus, Bell, Share2, Loader2, Clock, Percent, Radar } from 'lucide-react';
import Link from 'next/link';
import { formatDistanceToNow } from 'date-fns';
import { MiniSparkline } from '@/components/mini-sparkline';
import { formatMs, formatUptime } from '@/lib/engine/format';
import type { MonitorStats } from '@/lib/monitor-stats';

interface Monitor {
  id: string;
  name: string;
  url: string;
  status: string;
  lastCheckAt: string | null;
  stats?: MonitorStats;
}

interface Incident {
  id: string;
  status: string;
  summary: string | null;
  startedAt: string;
  monitor: { id: string; name: string };
}

export default function Dashboard() {
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    Promise.all([
      fetch('/api/monitors').then((r) => r.json()),
      fetch('/api/incidents').then((r) => r.json()),
    ])
      .then(([m, i]) => {
        setMonitors(m);
        setIncidents(i);
      })
      .catch((err) => console.error(err))
      .finally(() => setLoading(false));
  }, []);

  const upCount = monitors.filter((m) => m.status === 'UP').length;
  const recentIncidents = incidents.filter((i) => i.status !== 'RESOLVED').slice(0, 5);

  const overall = useMemo(() => {
    const mean = (values: (number | null | undefined)[]) => {
      const known = values.filter((v): v is number => typeof v === 'number');
      return known.length ? known.reduce((sum, v) => sum + v, 0) / known.length : null;
    };
    return { uptime: mean(monitors.map((m) => m.stats?.uptime30d)), typical: mean(monitors.map((m) => m.stats?.p50)) };
  }, [monitors]);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-6 lg:p-8">
      <div className="mb-8">
        <h1 className="text-3xl font-bold mb-2">Dashboard</h1>
        <p className="text-muted-foreground">Welcome back! Here&apos;s your monitoring overview.</p>
      </div>


      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4 mb-8">
        <Card className="p-6">
          <div className="flex items-start justify-between">
            <div>
              <p className="text-sm text-muted-foreground mb-1">Active Monitors</p>
              <p className="text-3xl font-bold">{monitors.length}</p>
            </div>
            <Activity className="w-8 h-8 text-primary opacity-20" />
          </div>
        </Card>

        <Card className="p-6">
          <div className="flex items-start justify-between">
            <div>
              <p className="text-sm text-muted-foreground mb-1">All Up</p>
              <p className="text-3xl font-bold text-green-600">
                {upCount}/{monitors.length}
              </p>
            </div>
            <CheckCircle2 className="w-8 h-8 text-green-600 opacity-20" />
          </div>
        </Card>

        <Card className="p-6">
          <div className="flex items-start justify-between">
            <div>
              <p className="text-sm text-muted-foreground mb-1">Uptime, 30 days</p>
              <p className="text-3xl font-bold tabular-nums">{formatUptime(overall.uptime)}</p>
            </div>
            <Percent className="w-8 h-8 text-green-600 opacity-20" />
          </div>
        </Card>

        <Card className="p-6">
          <div className="flex items-start justify-between">
            <div>
              <p className="text-sm text-muted-foreground mb-1">Typical response</p>
              <p className="text-3xl font-bold tabular-nums">{formatMs(overall.typical)}</p>
            </div>
            <Clock className="w-8 h-8 text-blue-600 opacity-20" />
          </div>
        </Card>

        <Card className="p-6">
          <div className="flex items-start justify-between">
            <div>
              <p className="text-sm text-muted-foreground mb-1">Open Incidents</p>
              <p className="text-3xl font-bold">{recentIncidents.length}</p>
            </div>
            <AlertCircle className="w-8 h-8 text-red-600 opacity-20" />
          </div>
        </Card>
      </div>

      <div className="grid lg:grid-cols-3 gap-8">

        <div className="lg:col-span-2 space-y-6">

          <Link href="/dashboard/war-room" className="block">
            <Card className="p-6 transition hover:bg-muted/40">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <h2 className="font-semibold flex items-center gap-2"><Radar className="w-5 h-5" /> War Room</h2>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Every service on one timeline. Scrub back through an outage to see what broke first, and why.
                  </p>
                </div>
                <ArrowRight className="w-4 h-4 shrink-0" />
              </div>
            </Card>
          </Link>


          <Card className="p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-semibold">Monitors</h2>
              <Link href="/dashboard/monitors">
                <Button variant="ghost" size="sm" className="gap-2">
                  View All <ArrowRight className="w-4 h-4" />
                </Button>
              </Link>
            </div>
            {monitors.length === 0 ? (
              <p className="text-sm text-muted-foreground text-center py-8">No monitors yet</p>
            ) : (
              <div className="space-y-2">
                {monitors.map((monitor) => {
                  return (
                    <Link key={monitor.id} href={`/dashboard/monitors/${monitor.id}`}>
                      <div className="flex items-center justify-between p-4 bg-muted/50 rounded-lg hover:bg-muted transition gap-4">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className={`w-3 h-3 rounded-full shrink-0 ${monitor.status === 'UP' ? 'bg-green-600' : monitor.status === 'DOWN' ? 'bg-red-600' : monitor.status === 'DEGRADED' ? 'bg-yellow-600' : 'bg-gray-400'}`} />
                          <div className="min-w-0">
                            <p className="font-medium truncate">{monitor.name}</p>
                            <p className="text-xs text-muted-foreground truncate">{monitor.url || 'Cron job'}</p>
                          </div>
                        </div>
                        <div className="flex items-center gap-4 shrink-0">
                          <MiniSparkline data={monitor.stats?.spark ?? []} />
                          <div className="text-right">
                            <p className="text-sm font-semibold tabular-nums">{formatUptime(monitor.stats?.uptime30d ?? null)}</p>
                            <p className="text-xs text-muted-foreground tabular-nums">{formatMs(monitor.stats?.p50 ?? null)}</p>
                          </div>
                        </div>
                      </div>
                    </Link>
                  );
                })}
              </div>
            )}
          </Card>
        </div>


        <div className="space-y-6">

          <Card className="p-6">
            <h3 className="font-semibold mb-4">Quick Actions</h3>
            <div className="space-y-2">
              <Link href="/dashboard/monitors">
                <Button variant="outline" className="w-full justify-start">
                  <Plus className="w-4 h-4 mr-2" />
                  Add Monitor
                </Button>
              </Link>
              <Link href="/dashboard/settings">
                <Button variant="outline" className="w-full justify-start">
                  <Bell className="w-4 h-4 mr-2" />
                  Configure Alerts
                </Button>
              </Link>
              <Link href="/dashboard/settings">
                <Button variant="outline" className="w-full justify-start">
                  <Share2 className="w-4 h-4 mr-2" />
                  Status Pages
                </Button>
              </Link>
            </div>
          </Card>


          <Card className="p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-semibold">Recent Incidents</h3>
              <Link href="/dashboard/incidents">
                <Button variant="ghost" size="sm" className="gap-2">
                  View All <ArrowRight className="w-4 h-4" />
                </Button>
              </Link>
            </div>
            {recentIncidents.length === 0 ? (
              <div className="text-center py-8">
                <CheckCircle2 className="w-12 h-12 text-green-600 mx-auto mb-2 opacity-50" />
                <p className="text-sm text-muted-foreground">No open incidents</p>
              </div>
            ) : (
              <div className="space-y-3">
                {recentIncidents.map((inc) => (
                  <div key={inc.id} className="flex items-start gap-3 pb-3 border-b border-border last:border-0">
                    <AlertCircle className="w-4 h-4 text-red-600 mt-0.5 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">{inc.summary ?? inc.monitor.name}</p>
                      <p className="text-xs text-muted-foreground capitalize">
                        {inc.status.toLowerCase()} &middot; {formatDistanceToNow(new Date(inc.startedAt), { addSuffix: true })}
                      </p>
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
