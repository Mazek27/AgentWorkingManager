import { useEffect, useState } from 'react';
import { copyText } from '@/lib/browser/clipboard';

export type CopyState = 'ok' | 'failed' | null;

/** Copies text and reports `ok` / `failed` for 1.5 s (then `null`) for an `aria-live` status next to the button. */
export function useCopyFeedback(): { copied: CopyState; copy: (text: string) => void } {
  const [copied, setCopied] = useState<CopyState>(null);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(id);
  }, [copied]);
  return { copied, copy: (text) => void copyText(text).then((ok) => setCopied(ok ? 'ok' : 'failed')) };
}
