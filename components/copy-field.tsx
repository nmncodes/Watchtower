'use client';

import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';

/** Text meant to be pasted somewhere else, with the button that copies it. */
export function CopyField({ value, label, multiline = false }: { value: string; label: string; multiline?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('Your browser blocked the clipboard. Select the text and copy it by hand.');
    }
  };
  return (
    <div className="flex items-start gap-2 rounded-md bg-muted p-2">
      <code className={`min-w-0 flex-1 px-1 py-1 font-mono text-xs ${multiline ? 'whitespace-pre-wrap break-all' : 'overflow-x-auto whitespace-nowrap'}`}>{value}</code>
      <Button type="button" variant="ghost" size="sm" onClick={copy} aria-label={copied ? 'Copied' : `Copy ${label}`}>
        {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
      </Button>
    </div>
  );
}
