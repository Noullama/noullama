import React, { useEffect, useRef, useState } from 'react';
import { cleanNoticeText } from './ui-state';
import { CheckCircleIcon as CheckCircle } from '@phosphor-icons/react/dist/icons/CheckCircle';
import { InfoIcon as Info } from '@phosphor-icons/react/dist/icons/Info';
import { WarningCircleIcon as AlertCircle } from '@phosphor-icons/react/dist/icons/WarningCircle';
import { XIcon as X } from '@phosphor-icons/react/dist/icons/X';

type Banner = { text: string; error: boolean; logs?: boolean; tone?: 'success' | 'info' };

// The app's notification: floats over the page instead of pushing it down,
// slides in, and fades out when dismissed. Errors stay until dismissed;
// other messages leave on their own after a few seconds.
export function Toast({ banner, onDismiss, onViewLogs }: { banner: Banner | null; onDismiss: () => void; onViewLogs?: () => void }) {
  const [shown, setShown] = useState<Banner | null>(banner);
  const [leaving, setLeaving] = useState(false);
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  useEffect(() => {
    if (banner) { setShown(banner); setLeaving(false); return; }
    if (!shown) return;
    setLeaving(true);
    const timer = window.setTimeout(() => { setShown(null); setLeaving(false); }, 180);
    return () => window.clearTimeout(timer);
  }, [banner?.text, banner?.error]);
  useEffect(() => {
    if (!banner || banner.error) return;
    const timer = window.setTimeout(() => dismiss.current(), 6000);
    return () => window.clearTimeout(timer);
  }, [banner?.text, banner?.error]);
  if (!shown) return null;
  const tone = shown.error ? 'error' : shown.tone ?? 'info';
  const ToneIcon = tone === 'error' ? AlertCircle : tone === 'success' ? CheckCircle : Info;
  const text = cleanNoticeText(shown.text);
  return <div className="toast-region">
    <div key={shown.text} className={`notice toast tone-${tone} ${shown.error ? 'error' : ''} ${leaving ? 'leaving' : ''}`} role={shown.error ? 'alert' : 'status'}>
      <span className="notice-text"><ToneIcon size={18}/><span>{text}</span></span>
      {shown.logs && onViewLogs && <button className="ghost" onClick={onViewLogs}>View logs</button>}
      <button className="icon-button small" aria-label="Dismiss notification" onClick={() => dismiss.current()}><X size={16}/></button>
    </div>
  </div>;
}
