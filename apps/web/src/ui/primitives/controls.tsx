import type { ButtonHTMLAttributes, ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { CheckIcon, CopyIcon, ErrorIcon, InfoIcon, WarningIcon } from "../icons";

/** `data-*` attributes a primitive passes through to its root element (test and styling hooks). */
export type DataAttributes = { [key: `data-${string}`]: string | undefined };

export type ButtonVariant = "primary" | "secondary" | "quiet" | "danger";

/** The app button. `loading` keeps the label, disables the button and marks it busy. */
export function Button({
  variant = "primary",
  loading = false,
  icon,
  className,
  disabled,
  children,
  type = "button",
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> & {
  variant?: ButtonVariant;
  loading?: boolean;
  icon?: ReactNode;
  type?: "button" | "submit" | "reset";
}) {
  const classes = ["btn", variant === "primary" ? "" : variant, className ?? ""].filter(Boolean).join(" ");
  return (
    <button
      {...rest}
      type={type}
      className={classes}
      disabled={disabled === true || loading}
      {...(loading ? { "aria-busy": true } : {})}
    >
      {icon}
      {children}
      {loading && <span className="btn-spinner" aria-hidden="true" />}
    </button>
  );
}

/** A two-state button (aria-pressed) with a check mark when on, so the state never rests on colour alone. */
export function Toggle({
  pressed,
  onPressedChange,
  children,
  disabled,
}: {
  pressed: boolean;
  onPressedChange: (next: boolean) => void;
  children: ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="toggle-btn"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={() => onPressedChange(!pressed)}
    >
      <span className="toggle-box" aria-hidden="true">{pressed && <CheckIcon size={16} />}</span>
      {children}
    </button>
  );
}

export type BannerTone = "info" | "warning" | "error";

/** A framed message with an icon. Errors are announced (role=alert); other tones are notes unless `role` says otherwise. */
export function Banner({
  tone = "info",
  title,
  children,
  role,
  action,
  ...data
}: {
  tone?: BannerTone;
  title?: ReactNode;
  children?: ReactNode;
  role?: "status" | "alert" | "note";
  action?: ReactNode;
} & DataAttributes) {
  const Icon = tone === "error" ? ErrorIcon : tone === "warning" ? WarningIcon : InfoIcon;
  return (
    <div {...data} className={`banner ${tone}`} role={role ?? (tone === "error" ? "alert" : "note")}>
      <Icon />
      <div className="banner-body">
        {title != null && <p className="banner-title">{title}</p>}
        {children}
      </div>
      {action != null && <div className="banner-action">{action}</div>}
    </div>
  );
}

export function EmptyState({ title, children, action }: { title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty-state">
      <p className="empty-title">{title}</p>
      {children != null && <div className="empty-body">{children}</div>}
      {action != null && <div className="empty-action">{action}</div>}
    </div>
  );
}

export function LoadingState({ label = "Loading..." }: { label?: string }) {
  return (
    <p className="loading-state" role="status">
      {label}
    </p>
  );
}

/** Placeholder rules while data loads. Decorative: pair it with a <LoadingState> for the announcement. */
export function Skeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div className="skeleton" aria-hidden="true">
      {Array.from({ length: Math.max(1, lines) }, (_, i) => (
        <span key={i} className="skeleton-line" />
      ))}
    </div>
  );
}

export function ErrorState({ title, children, retry }: { title: ReactNode; children?: ReactNode; retry?: () => void }) {
  return (
    <div className="error-state" role="alert">
      <ErrorIcon />
      <div>
        <p className="error-title">{title}</p>
        {children}
        {retry && (
          <Button variant="secondary" onClick={retry}>
            Try again
          </Button>
        )}
      </div>
    </div>
  );
}

/** A read-only value with a Copy button; the result is announced in a polite live region. */
export function CopyField({ label, value }: { label: string; value: string }) {
  const id = useId();
  const [message, setMessage] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setMessage("Copied.");
    } catch {
      setMessage("Could not copy. Select the text and copy it yourself.");
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setMessage(""), 4000);
  }
  return (
    <div className="copy-field">
      <label htmlFor={id}>{label}</label>
      <div className="copy-row">
        <input id={id} className="num" readOnly value={value} onFocus={(e) => e.currentTarget.select()} />
        <Button variant="secondary" icon={<CopyIcon />} onClick={() => void copy()}>
          Copy
        </Button>
      </div>
      <p className="copy-status" role="status" aria-live="polite">
        {message}
      </p>
    </div>
  );
}

export function CodeBlock({ code, label }: { code: string; label?: string }) {
  return (
    <pre className="code-block" {...(label ? { "aria-label": label } : {})} tabIndex={0}>
      <code>{code}</code>
    </pre>
  );
}
