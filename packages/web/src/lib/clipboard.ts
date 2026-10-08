import { topOverlay } from './overlay';

/**
 * Copies via the async Clipboard API, falling back to execCommand (plain-HTTP LAN addresses have no clipboard API).
 * The fallback textarea goes into the topmost open overlay when there is one (content outside a modal is inert and a
 * focus trap would pull focus back from it).
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy path
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  (topOverlay() ?? document.body).appendChild(area);
  area.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}
