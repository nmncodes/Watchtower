'use client';

import { useState } from 'react';
import { signOut } from 'next-auth/react';
import { Lock, Loader2, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

async function call(method: 'PATCH' | 'DELETE', body: object) {
  const res = await fetch('/api/account', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? 'Something went wrong. Try again.');
}

export function ChangePassword() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await call('PATCH', { current, next });
      setCurrent('');
      setNext('');
      toast.success('Password changed');
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="p-6">
      <h2 className="flex items-center gap-2 text-lg font-semibold"><Lock className="w-5 h-5" /> Password</h2>
      <form onSubmit={submit} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="pw-current">Current password</Label>
          <Input id="pw-current" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
          <p className="text-xs text-muted-foreground">Leave this empty if you signed up with Google.</p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="pw-next">New password</Label>
          <Input id="pw-next" type="password" autoComplete="new-password" minLength={8} required value={next} onChange={(e) => setNext(e.target.value)} />
        </div>
        <Button type="submit" variant="outline" disabled={busy || next.length < 8}>{busy && <Loader2 className="size-4 animate-spin" />}Change password</Button>
      </form>
    </Card>
  );
}

export function DeleteAccount({ email }: { email: string }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const matches = email !== '' && typed.trim().toLowerCase() === email.toLowerCase();
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!matches) return;
    setBusy(true);
    try {
      await call('DELETE', { email: typed });
      await signOut({ callbackUrl: '/' });
    } catch (error) {
      toast.error((error as Error).message);
      setBusy(false);
    }
  };
  return (
    <Card className="p-6 border-destructive">
      <h2 className="flex items-center gap-2 text-lg font-semibold text-destructive"><Trash2 className="w-5 h-5" /> Delete account</h2>
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm text-muted-foreground">This deletes every monitor, incident, status page and channel you have, right away and for good.</p>
        <div className="space-y-1.5">
          <Label htmlFor="del-email">Type {email || 'your email address'} to confirm</Label>
          <Input id="del-email" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
        </div>
        <Button type="submit" variant="destructive" disabled={!matches || busy}>{busy && <Loader2 className="size-4 animate-spin" />}Delete my account</Button>
      </form>
    </Card>
  );
}
