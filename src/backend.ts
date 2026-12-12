// The UI's one route to the Rust backend. In the desktop webview that is
// Tauri IPC; in a browser it is the bridge the app serves beside the local
// API (`POST /ui/command/<command>`, see src-tauri/src/web.rs). The served
// index.html carries a marker meta tag so the Vite preview (no backend)
// stays distinct from the browser interface (full backend).
import { invoke as tauriInvoke, isTauri as tauriIsTauri } from '@tauri-apps/api/core';
import { listen as tauriListen, type Event, type UnlistenFn } from '@tauri-apps/api/event';
import { openUrl as tauriOpenUrl } from '@tauri-apps/plugin-opener';

export const isTauri = tauriIsTauri;

const NO_BACKEND = 'Launch the desktop app with npm run desktop to use the local backend.';

export function isWebUi(): boolean {
  return !tauriIsTauri() && !!document.querySelector('meta[name="noullama-web-ui"]');
}

/** A backend answers commands: the desktop app, or the browser interface. */
export function backendConnected(): boolean {
  return tauriIsTauri() || isWebUi();
}

// Browser-access switched off in the desktop app while a tab is open: the
// server marks those responses instead of returning an error body, and the
// tab shows a lock screen (main.tsx) until a command succeeds again.
export const WEB_DISABLED_EVENT = 'noullama-web-disabled';
export const WEB_RESTORED_EVENT = 'noullama-web-restored';
let webDisabled = false;
let invokeSeq = 0;
// Sequence of the newest invoke at the moment disabling was observed, so a
// slow success that started before the disable cannot clear the lock.
let disabledAtSeq = 0;
function setWebDisabled(disabled: boolean) {
  if (disabled === webDisabled) return;
  webDisabled = disabled;
  window.dispatchEvent(new CustomEvent(disabled ? WEB_DISABLED_EVENT : WEB_RESTORED_EVENT));
}

export async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (tauriIsTauri()) return tauriInvoke<T>(command, args);
  if (!isWebUi()) throw new Error(NO_BACKEND);
  const mySeq = ++invokeSeq;
  let response: Response;
  try {
    response = await fetch(`/ui/command/${encodeURIComponent(command)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(args ?? {}),
    });
  } catch {
    throw new Error('Could not reach the local backend. Is Noullama still running?');
  }
  if (response.headers.get('x-noullama-web-disabled') === '1') {
    disabledAtSeq = invokeSeq;
    setWebDisabled(true);
    throw new Error('Browser interface is disabled.');
  }
  if (response.ok && disabledAtSeq < mySeq) setWebDisabled(false);
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  if (!response.ok) {
    const error = (data as { error?: unknown } | null)?.error;
    const nested = (error as { message?: unknown } | null)?.message;
    const message = typeof nested === 'string' ? nested : typeof error === 'string' ? error : null;
    throw new Error(message ?? `The local backend failed (${response.status}).`);
  }
  return data as T;
}

export function listen<T>(event: string, handler: (e: Event<T>) => void): Promise<UnlistenFn> {
  if (tauriIsTauri()) return tauriListen<T>(event, handler);
  // Desktop-only events (quit requests) never reach a browser tab.
  return Promise.resolve(() => {});
}

export async function openUrl(url: string): Promise<void> {
  if (tauriIsTauri()) return tauriOpenUrl(url);
  window.open(url, '_blank', 'noopener');
}
