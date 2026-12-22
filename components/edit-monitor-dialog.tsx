'use client';

import { useState, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { updateMonitorSchema } from '@/lib/validations';
import { describeInterval, GRACE_PERIODS, JOB_INTERVALS } from '@/components/heartbeat-setup';

interface Monitor {
  id: string;
  name: string;
  url: string;
  interval: number;
  region: string;
  sloTarget: number;
  latencyObjectiveMs: number | null;
  dependencies?: { id: string }[];
  kind?: 'HTTP' | 'HEARTBEAT';
  graceSeconds?: number;
  expectBody?: string | null;
  acceptStatus?: number | null;
}

interface EditMonitorDialogProps {
  monitor: Monitor;
  /** monitors this one could depend on */
  others: { id: string; name: string }[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdated: (monitor: any) => void;
}

export function EditMonitorDialog({ monitor, others, open, onOpenChange, onUpdated }: EditMonitorDialogProps) {
  const [loading, setLoading] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const isJob = monitor.kind === 'HEARTBEAT';

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setErrors({});

    const formData = new FormData(e.currentTarget);
    const raw = {
      name: formData.get('name') as string,
      ...(isJob
        ? { interval: Number(formData.get('interval')), graceSeconds: Number(formData.get('graceSeconds')) }
        : {
            url: formData.get('url') as string,
            expectBody: (formData.get('expectBody') as string) || null,
            acceptStatus: formData.get('acceptStatus') ? Number(formData.get('acceptStatus')) : null,
          }),
      sloTarget: Number(formData.get('sloTarget')),
      latencyObjectiveMs: formData.get('latencyObjectiveMs') ? Number(formData.get('latencyObjectiveMs')) : null,
      dependencyIds: formData.getAll('dependencyIds') as string[],
    };

    const result = updateMonitorSchema.safeParse(raw);
    if (!result.success) {
      const fieldErrors: Record<string, string> = {};
      result.error.issues.forEach((issue) => {
        fieldErrors[issue.path[0] as string] = issue.message;
      });
      setErrors(fieldErrors);
      return;
    }

    setLoading(true);
    try {
      const res = await fetch(`/api/monitors/${monitor.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(result.data),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to update monitor');
      }

      const updated = await res.json();
      toast.success('Monitor updated successfully');
      onUpdated(updated);
      onOpenChange(false);
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Edit Monitor</DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4 mt-2">
          <div>
            <Label htmlFor="edit-name">Name</Label>
            <Input id="edit-name" name="name" defaultValue={monitor.name} />
            {errors.name && <p className="text-sm text-destructive mt-1">{errors.name}</p>}
          </div>

          {isJob ? (
            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label htmlFor="edit-interval">It should run</Label>
                <select id="edit-interval" name="interval" defaultValue={monitor.interval} className="mt-1 h-9 w-full rounded-md border border-input bg-transparent px-2 text-sm">
                  {[...new Set([...JOB_INTERVALS, monitor.interval])].sort((a, b) => a - b).map((s) => <option key={s} value={s}>{describeInterval(s)}</option>)}
                </select>
              </div>
              <div>
                <Label htmlFor="edit-grace">Alert if late by</Label>
                <select id="edit-grace" name="graceSeconds" defaultValue={monitor.graceSeconds ?? 300} className="mt-1 h-9 w-full rounded-md border border-input bg-transparent px-2 text-sm">
                  {[...new Set([...GRACE_PERIODS, monitor.graceSeconds ?? 300])].sort((a, b) => a - b).map((s) => <option key={s} value={s}>{describeInterval(s).replace('Every ', '').replace(/^(minute|hour)$/, '1 $1')}</option>)}
                </select>
              </div>
            </div>
          ) : (
            <>
              <div>
                <Label htmlFor="edit-url">URL</Label>
                <Input id="edit-url" name="url" defaultValue={monitor.url} />
                {errors.url && <p className="text-sm text-destructive mt-1">{errors.url}</p>}
              </div>
              <div className="grid grid-cols-[1fr_9rem] gap-4">
                <div>
                  <Label htmlFor="edit-body">Page must contain</Label>
                  <Input id="edit-body" name="expectBody" maxLength={200} placeholder="Optional text" defaultValue={monitor.expectBody ?? ''} />
                </div>
                <div>
                  <Label htmlFor="edit-status">Also accept</Label>
                  <Input id="edit-status" name="acceptStatus" type="number" min={100} max={599} placeholder="e.g. 401" defaultValue={monitor.acceptStatus ?? ''} />
                  {errors.acceptStatus && <p className="text-sm text-destructive mt-1">{errors.acceptStatus}</p>}
                </div>
              </div>
            </>
          )}

          {others.length > 0 && (
            <fieldset>
              <legend className="text-sm font-medium">Depends on</legend>
              <p className="mt-1 text-sm text-muted-foreground">If one of these is down, it gets the blame and you get one alert instead of several.</p>
              <div className="mt-2 max-h-36 space-y-1.5 overflow-y-auto">
                {others.map((other) => (
                  <label key={other.id} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      name="dependencyIds"
                      value={other.id}
                      defaultChecked={monitor.dependencies?.some((d) => d.id === other.id)}
                      className="size-4 accent-foreground"
                    />
                    {other.name}
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          <div className="grid grid-cols-2 gap-4">
            <div>
              <Label htmlFor="edit-slo">Availability target (%)</Label>
              <Input id="edit-slo" name="sloTarget" type="number" step="any" min={90} max={99.999} defaultValue={monitor.sloTarget} />
              {errors.sloTarget && <p className="text-sm text-destructive mt-1">{errors.sloTarget}</p>}
            </div>
            <div>
              <Label htmlFor="edit-latency">{isJob ? 'Too long above (ms)' : 'Slow above (ms)'}</Label>
              <Input id="edit-latency" name="latencyObjectiveMs" type="number" min={50} max={30000} placeholder="Not set" defaultValue={monitor.latencyObjectiveMs ?? ''} />
              {errors.latencyObjectiveMs && <p className="text-sm text-destructive mt-1">{errors.latencyObjectiveMs}</p>}
            </div>
          </div>


          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={loading}>
              {loading && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
              Save Changes
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
