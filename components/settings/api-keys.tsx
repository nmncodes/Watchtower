'use client';

import { useEffect, useState } from 'react';
import { formatDistanceToNow } from 'date-fns';
import { KeyRound, Loader2, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { CopyField } from '@/components/copy-field';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';

interface Key {
  id: string;
  name: string;
  prefix: string;
  lastUsedAt: string | null;
}

export function ApiKeys() {
  const [keys, setKeys] = useState<Key[]>([]);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/api-keys').then((r) => (r.ok ? r.json() : [])).then(setKeys).catch(() => undefined);
  }, []);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const res = await fetch('/api/api-keys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setFresh(data.key);
      setKeys((all) => [{ ...data, lastUsedAt: null }, ...all]);
      setName('');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not create the key');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    const res = await fetch(`/api/api-keys/${id}`, { method: 'DELETE' });
    if (!res.ok) return void toast.error('Could not delete the key');
    setKeys((all) => all.filter((k) => k.id !== id));
    toast.success('Key deleted. Anything still using it will be refused.');
  };

  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  return (
    <Card className="p-6">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-semibold"><KeyRound className="w-5 h-5" /> Deploy tracking</h2>
        <p className="mt-1 text-sm text-muted-foreground">Tell Watchtower when you deploy. If a service breaks soon after, the alert names the version to roll back.</p>
      </div>

      {fresh && (
        <div className="space-y-3 text-sm">
          <p className="font-medium">Copy this key now. It will not be shown again.</p>
          <CopyField label="API key" value={fresh} />
          <p>Then add this to the end of your deploy script, with your own monitor name:</p>
          <CopyField
            multiline
            label="deploy command"
            value={`curl -fsS -X POST ${origin}/api/deploys \\\n  -H "Authorization: Bearer $WATCHTOWER_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"monitor":"Orders API","version":"'"$(git rev-parse --short HEAD)"'"}'`}
          />
        </div>
      )}

      <form onSubmit={create} className="flex gap-2">
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, e.g. GitHub Actions" aria-label="Key name" maxLength={60} required />
        <Button type="submit" disabled={busy || !name.trim()}>{busy && <Loader2 className="size-4 animate-spin" />}Create key</Button>
      </form>

      {keys.length > 0 && (
        <ul className="divide-y divide-border text-sm">
          {keys.map((key) => (
            <li key={key.id} className="flex items-center justify-between gap-4 py-2">
              <span className="min-w-0 truncate"><span className="font-medium">{key.name}</span> <span className="font-mono text-xs text-muted-foreground">{key.prefix}…</span></span>
              <span className="flex shrink-0 items-center gap-2 text-muted-foreground">
                {key.lastUsedAt ? `Used ${formatDistanceToNow(new Date(key.lastUsedAt), { addSuffix: true })}` : 'Never used'}
                <Button variant="ghost" size="sm" onClick={() => remove(key.id)} aria-label={`Delete ${key.name}`}><Trash2 className="size-4" /></Button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
