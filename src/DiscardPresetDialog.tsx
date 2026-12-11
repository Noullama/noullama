import { busyButton } from './busy-button';
import React, { useEffect, useRef } from 'react';
import { WarningCircleIcon as AlertCircle } from '@phosphor-icons/react/dist/icons/WarningCircle';

// Asks before switching presets with unsaved edits. Cancel has focus, and
// Escape or a click on the backdrop cancels.
export function DiscardPresetDialog({ open, pending, onCancel, onConfirm }: { open: boolean; pending: boolean; onCancel: () => void; onConfirm: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) { element.showModal(); cancel.current?.focus(); }
    else if (!open && element.open) element.close();
  }, [open]);
  return <dialog ref={dialog} className="quit-dialog" aria-labelledby="discard-preset-title" aria-describedby="discard-preset-description" onCancel={event => { event.preventDefault(); if (!pending) onCancel(); }} onClick={event => {
    if (event.target !== dialog.current || pending) return;
    const bounds = dialog.current.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onCancel();
  }}>
    <AlertCircle size={24} aria-hidden="true"/>
    <h2 id="discard-preset-title">Discard unsaved changes?</h2>
    <p id="discard-preset-description">Switching presets will discard your unsaved edits to the questions and state. This cannot be undone.</p>
    <div className="quit-dialog-actions"><button ref={cancel} className="secondary" {...busyButton(pending, false, false)} onClick={onCancel}>Keep editing</button><button className="danger" {...busyButton(pending)} onClick={onConfirm}>Discard and switch</button></div>
  </dialog>;
}
