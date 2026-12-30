import React, { useEffect, useRef, useState } from 'react';
import { XIcon as X } from '@phosphor-icons/react/dist/icons/X';

// Shown once when an attached image is over 15 MB: large files slow the
// model's response, and a resized copy is usually just as useful.
export function LargeImageDialog({ open, onClose }: { open: boolean; onClose: (dontShowAgain: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [hide, setHide] = useState(false);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) { setHide(false); element.showModal(); }
    else if (!open && element.open) element.close();
  }, [open]);
  const close = () => onClose(hide);
  return <dialog ref={dialog} className="quit-dialog large-image-dialog" aria-labelledby="large-image-title" aria-describedby="large-image-description" onCancel={event => { event.preventDefault(); close(); }}>
    <button type="button" className="icon-button small dialog-close" aria-label="Close" onClick={close}><X size={16}/></button>
    <h2 id="large-image-title">Large image added</h2>
    <p id="large-image-description">This image is over 15 MB. Larger images can increase response time, and a smaller, resized or compressed copy will usually be faster.</p>
    <label><span className="checkbox-field"><input type="checkbox" checked={hide} onChange={e => setHide(e.target.checked)}/><span className="checkbox-mark" aria-hidden="true"/></span> Don't show this again</label>
    <div className="quit-dialog-actions"><button type="button" className="secondary" onClick={close}>Got it</button></div>
  </dialog>;
}
