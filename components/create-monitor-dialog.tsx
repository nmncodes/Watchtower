'use client';

import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Plus, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { createHeartbeatSchema, createMonitorSchema } from '@/lib/validations';
import { describeInterval, GRACE_PERIODS, HeartbeatSetup, JOB_INTERVALS } from '@/components/heartbeat-setup';

interface CreateMonitorDialogProps {
  onCreated: (monitor: any) => void;
}

export function CreateMonitorDialog({ onCreated }: CreateMonitorDialogProps) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submitLockRef = useRef(false);
  const [kind, setKind] = useState<'HTTP' | 'HEARTBEAT'>('HTTP');
  const [token, setToken] = useState<string | null>(null);

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setErrors({});
      setToken(null);
    }
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (loading || submitLockRef.current) return;
    setErrors({});

    const formData = new FormData(e.currentTarget);
    const result =
      kind === 'HEARTBEAT'
        ? createHeartbeatSchema.safeParse({
            kind,
            name: formData.get('name'),
            interval: Number(formData.get('jobInterval')),
            graceSeconds: Number(formData.get('graceSeconds')),
          })
        : createMonitorSchema.safeParse({
            name: formData.get('name'),
            url: formData.get('url'),
            interval: Number(formData.get('interval')),
            region: formData.get('region'),
          });
    if (!result.success) {
      const fieldErrors: Record<string, string> = {};
      result.error.issues.forEach((issue) => {
        fieldErrors[issue.path[0] as string] = issue.message;
      });
      setErrors(fieldErrors);
      return;
    }

    submitLockRef.current = true;
    setLoading(true);
    try {
      const res = await fetch('/api/monitors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(result.data),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to create monitor');
      }

      const monitor = await res.json();
      onCreated(monitor);
      toast.success('Monitor created successfully');
      if (monitor.heartbeatToken) setToken(monitor.heartbeatToken);
      else changeOpen(false);
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      submitLockRef.current = false;
      setLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button className="gap-2">
          <Plus className="w-4 h-4" />
          <span className="hidden sm:inline">Add Monitor</span>
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{token ? 'Connect your job' : 'Add Monitor'}</DialogTitle>
        </DialogHeader>
        {token ? (
          <div className="mt-2 space-y-5">
            <HeartbeatSetup token={token} />
            <div className="flex justify-end"><Button onClick={() => changeOpen(false)}>Done</Button></div>
          </div>
        ) : (
        <form onSubmit={handleSubmit} className="space-y-4 mt-2">
          <fieldset className="grid grid-cols-2 gap-2">
            <legend className="sr-only">What to watch</legend>
            {([
              ['HTTP', 'Website or API', 'Watchtower visits it'],
              ['HEARTBEAT', 'Cron job', 'It tells Watchtower it ran'],
            ] as const).map(([value, title, detail]) => (
              <label key={value} className={`cursor-pointer rounded-md border p-3 text-sm has-focus-visible:ring-2 has-focus-visible:ring-ring ${kind === value ? 'border-foreground' : 'border-border'}`}>
                <input type="radio" name="kind" value={value} checked={kind === value} onChange={() => { setKind(value); setErrors({}); }} className="sr-only" />
                <span className="block font-medium">{title}</span>
                <span className="block text-muted-foreground">{detail}</span>
              </label>
            ))}
          </fieldset>

          <div>
            <Label htmlFor="name">Name</Label>
            <Input id="name" name="name" key={kind} placeholder={kind === 'HTTP' ? 'Shop homepage' : 'Nightly backup'} />
            {errors.name && <p className="text-sm text-destructive mt-1">{errors.name}</p>}
          </div>

          {kind === 'HTTP' ? (
            <>
              <div>
                <Label htmlFor="url">URL</Label>
                <Input id="url" name="url" placeholder="https://example.com" />
                {errors.url && <p className="text-sm text-destructive mt-1">{errors.url}</p>}
              </div>
              <input type="hidden" name="interval" value="900" />
              <input type="hidden" name="region" value="USA" />
              <div className="text-sm text-muted-foreground p-2 bg-muted/50 rounded-md">
                Monitor will check every 15 minutes.
              </div>
            </>
          ) : (
            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label htmlFor="jobInterval">It should run</Label>
                <select id="jobInterval" name="jobInterval" defaultValue={86400} className="mt-1 h-9 w-full rounded-md border border-input bg-transparent px-2 text-sm">
                  {JOB_INTERVALS.map((s) => <option key={s} value={s}>{describeInterval(s)}</option>)}
                </select>
              </div>
              <div>
                <Label htmlFor="graceSeconds">Alert if late by</Label>
                <select id="graceSeconds" name="graceSeconds" defaultValue={900} className="mt-1 h-9 w-full rounded-md border border-input bg-transparent px-2 text-sm">
                  {GRACE_PERIODS.map((s) => <option key={s} value={s}>{describeInterval(s).replace('Every ', '').replace(/^(minute|hour)$/, '1 $1')}</option>)}
                </select>
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => changeOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={loading}>
              {loading && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
              Create Monitor
            </Button>
          </div>
        </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
