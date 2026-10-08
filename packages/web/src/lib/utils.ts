import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

/** tailwind-merge that knows the AWM radius tokens (`rounded-card|board|ctl|seg|key`, index.css @theme). */
const twMerge = extendTailwindMerge({ extend: { theme: { radius: ['card', 'board', 'ctl', 'seg', 'key'] } } });

/** Joins class names (clsx: strings, arrays, `{ cls: condition }`); later Tailwind classes win over conflicting ones. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
