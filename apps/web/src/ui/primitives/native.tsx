import type { ReactNode } from "react";
import { useEffect, useId, useRef } from "react";
import { CloseIcon } from "../icons";

export interface SelectOption {
  value: string;
  label: string;
}

/** A labelled native <select>. */
export function Select({
  label,
  value,
  onChange,
  options,
  disabled,
  hint,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly SelectOption[];
  disabled?: boolean;
  hint?: ReactNode;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div className="control">
      <label htmlFor={id}>{label}</label>
      <select
        id={id}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.currentTarget.value)}
        {...(hint != null ? { "aria-describedby": hintId } : {})}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
      {hint != null && <p id={hintId} className="control-hint">{hint}</p>}
    </div>
  );
}

/**
 * A native modal <dialog>: showModal() when `open`, Escape and the Close button call `onClose`, and the browser
 * returns focus to the element that opened it.
 */
export function Dialog({
  open,
  onClose,
  title,
  children,
  actions,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClose={() => {
        if (open) onClose();
      }}
    >
      <div className="dialog-head">
        <h2 id={titleId} className="dialog-title">{title}</h2>
        <button type="button" className="btn quiet" aria-label="Close" onClick={onClose}>
          <CloseIcon />
        </button>
      </div>
      <div className="dialog-body">{children}</div>
      {actions != null && <div className="dialog-actions">{actions}</div>}
    </dialog>
  );
}
