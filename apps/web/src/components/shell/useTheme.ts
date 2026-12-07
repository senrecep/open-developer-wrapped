import { useCallback, useEffect, useState } from "react";

export type ThemeChoice = "system" | "light" | "dark";
export const THEME_CHOICES: readonly ThemeChoice[] = Object.freeze(["system", "light", "dark"]);
/** localStorage key shared with public/theme-init.js, which applies the choice before first paint. */
export const THEME_STORAGE_KEY = "odw-theme";

export function isThemeChoice(v: unknown): v is ThemeChoice {
  return v === "system" || v === "light" || v === "dark";
}

function readChoice(): ThemeChoice {
  try {
    const v = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeChoice(v) ? v : "system";
  } catch {
    return "system";
  }
}

/** Sets or clears html[data-theme]; "system" leaves the colour scheme to prefers-color-scheme. */
export function applyThemeChoice(choice: ThemeChoice, root: { setAttribute(n: string, v: string): void; removeAttribute(n: string): void }): void {
  if (choice === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", choice);
}

/** The user's theme choice (System / Light / Dark), persisted and applied to <html>. */
export function useTheme(): { theme: ThemeChoice; setTheme: (t: ThemeChoice) => void } {
  const [theme, setThemeState] = useState<ThemeChoice>(() => (typeof window === "undefined" ? "system" : readChoice()));

  useEffect(() => {
    applyThemeChoice(theme, document.documentElement);
  }, [theme]);

  // Another tab changed the choice: follow it.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === THEME_STORAGE_KEY) setThemeState(isThemeChoice(e.newValue) ? e.newValue : "system");
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const setTheme = useCallback((t: ThemeChoice) => {
    try {
      if (t === "system") window.localStorage.removeItem(THEME_STORAGE_KEY);
      else window.localStorage.setItem(THEME_STORAGE_KEY, t);
    } catch {
      // Storage blocked: the choice lasts for this page only.
    }
    setThemeState(t);
  }, []);

  return { theme, setTheme };
}
