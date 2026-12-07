import type { FormEvent, InputHTMLAttributes, ReactNode } from "react";
import { useId } from "react";
import "./fonts.css";
import "./tokens.css";
import "./ui.css";
import "../dashboard/dashboard.css";
import "../components/panel/panel.css";
import "./primitives/primitives.css";

export function Card({ children }: { children: ReactNode }) {
  return <section className="card stack">{children}</section>;
}

export function Field({ label, ...props }: { label: string } & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} {...props} />
    </div>
  );
}

export function ErrorText({ message }: { message: string | null }) {
  return message ? <p role="alert" className="error">{message}</p> : null;
}

export function onSubmit(fn: () => void | Promise<void>) {
  return (e: FormEvent) => {
    e.preventDefault();
    void fn();
  };
}
