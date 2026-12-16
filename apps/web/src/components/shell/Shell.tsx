import type { ReactNode } from "react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router";
import { authClient, type Me } from "../../api-client";
import { CloseIcon, MenuIcon } from "../../ui/icons";
import { LoadingState } from "../../ui/primitives";
import { readLookupMarker } from "../../lookup/model";
import { SessionGate } from "../AppShell";
import { ThemeMenu } from "./ThemeMenu";
import "./shell.css";

// The public page is only ever needed on /p/:slug, so it stays out of the sign-in and app chunks.
const PublicPage = lazy(() => import("../../public/PublicPage").then((m) => ({ default: m.PublicPage })));
// The public lookup pages (ODW_PUBLIC_LOOKUP) load only on /lookup routes, which exist only when the server marks the page.
const LookupFormPage = lazy(() => import("../../lookup/LookupScreens").then((m) => ({ default: m.LookupFormPage })));
const LookupReportPage = lazy(() => import("../../lookup/LookupScreens").then((m) => ({ default: m.LookupReportPage })));
const ErasurePage = lazy(() => import("../../lookup/ErasurePage").then((m) => ({ default: m.ErasurePage })));
const MeHomePage = lazy(() => import("../../me/MeScreens").then((m) => ({ default: m.MeHomePage })));
const MeReportPage = lazy(() => import("../../me/MeScreens").then((m) => ({ default: m.MeReportPage })));
const MeSettingsPage = lazy(() => import("../../me/MeScreens").then((m) => ({ default: m.MeSettingsPage })));
const UserPage = lazy(() => import("../../me/MeScreens").then((m) => ({ default: m.UserPage })));
// The hosted landing page: `/` for a signed-out visitor, only when the public lookup is on.
const LandingScreen = lazy(() => import("../../landing/LandingScreen").then((m) => ({ default: m.LandingScreen })));
const LOOKUP_ENABLED = readLookupMarker().enabled;
const ME_PAGES = { home: MeHomePage, report: MeReportPage, settings: MeSettingsPage, user: UserPage } as const;

/** Keeps the layout chrome on screen while a route chunk loads: a quiet status line, no spinner. */
function RouteSuspense({ children }: { children: ReactNode }) {
  return <Suspense fallback={<LoadingState />}>{children}</Suspense>;
}

interface NavItem {
  to: string;
  label: string;
  end?: boolean;
  subs?: readonly NavItem[];
}

/** Primary navigation, in rail order. */
export const PRIMARY_NAV: readonly NavItem[] = Object.freeze([
  { to: "/", label: "Overview", end: true },
  { to: "/wrapped", label: "Wrapped" },
  { to: "/repos", label: "Repositories" },
  { to: "/sync", label: "Sync" },
  { to: "/connections", label: "Connections" },
  { to: "/identity", label: "Identity" },
  {
    to: "/settings/data",
    label: "Settings",
    subs: [
      { to: "/settings/data", label: "Data" },
      { to: "/settings/security", label: "Security" },
      { to: "/about-data", label: "About data" },
    ],
  },
]);

const SETTINGS_PATHS = ["/settings/data", "/settings/security", "/about-data"];

export function Wordmark({ compact = false }: { compact?: boolean }) {
  return (
    // Named by its own text so the accessible name always contains what is visible (WCAG 2.5.3):
    // "ODW Open Developer Wrapped, Overview", with the full name read out even when only the mark shows.
    <Link to="/" className="wordmark">
      <span className="wordmark-mark">ODW</span>
      <span className={compact ? "sr-only" : "wordmark-name"}> Open Developer Wrapped</span>
      <span className="sr-only">, Overview</span>
    </Link>
  );
}

function SkipLink() {
  return (
    <a className="skip-link" href="#main">
      Skip to content
    </a>
  );
}

function PrimaryNav({ onNavigate }: { onNavigate?: () => void }) {
  const { pathname } = useLocation();
  return (
    <nav aria-label="Primary" className="rail-nav">
      <ul>
        {PRIMARY_NAV.map((item) => {
          const inSettings = item.subs !== undefined && SETTINGS_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
          return (
            <li key={item.label}>
              {item.subs ? (
                <>
                  <span className={inSettings ? "rail-group active-group" : "rail-group"}>{item.label}</span>
                  <ul className="rail-subs">
                    {item.subs.map((s) => (
                      <li key={s.to}>
                        <NavLink to={s.to} end {...(onNavigate ? { onClick: onNavigate } : {})}>
                          {s.label}
                        </NavLink>
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <NavLink to={item.to} end={item.end === true} {...(onNavigate ? { onClick: onNavigate } : {})}>
                  {item.label}
                </NavLink>
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function RailFooter({ me }: { me: Me }) {
  const navigate = useNavigate();
  async function logout() {
    await authClient.signOut();
    navigate("/login", { replace: true });
  }
  return (
    <div className="rail-foot">
      <p className="rail-identity">
        <span className="rail-identity-name">{me.user.name || me.user.email}</span>
        {me.user.name && <span className="rail-identity-email">{me.user.email}</span>}
      </p>
      <ThemeMenu side="top" triggerClassName="btn quiet rail-btn" />
      <button type="button" className="btn quiet rail-btn" onClick={() => void logout()}>
        Log out
      </button>
    </div>
  );
}

/** Narrow screens: a native modal <dialog> holding the rail. Escape closes it; focus goes back to the Menu button. */
function NavDrawer({ me }: { me: Me }) {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const { pathname } = useLocation();

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  // A route change closes the drawer.
  useEffect(() => setOpen(false), [pathname]);

  return (
    <>
      <button
        ref={button}
        type="button"
        className="btn quiet topbar-menu"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <MenuIcon />
        <span>Menu</span>
      </button>
      <dialog
        ref={dialog}
        className="drawer on-navy"
        aria-label="Navigation"
        onClose={() => {
          setOpen(false);
          button.current?.focus();
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) setOpen(false);
        }}
      >
        {open && (
          <div className="rail-inner">
            <div className="drawer-head">
              <Wordmark />
              <button type="button" className="btn quiet rail-btn" aria-label="Close menu" onClick={() => setOpen(false)}>
                <CloseIcon />
              </button>
            </div>
            <PrimaryNav onNavigate={() => setOpen(false)} />
            <RailFooter me={me} />
          </div>
        )}
      </dialog>
    </>
  );
}

/** The working app: rail (or a top bar with a drawer below 1024px) beside the main column. */
export function OperateLayout() {
  const { pathname } = useLocation();
  const landing =
    LOOKUP_ENABLED && pathname === "/" ? (
      <main id="main" tabIndex={-1} className="public-main">
        <RouteSuspense>
          <LandingScreen />
        </RouteSuspense>
      </main>
    ) : undefined;
  return (
    <SessionGate loggedOut={landing}>
      {(me) => (
        <div className="operate">
          <SkipLink />
          <aside className="app-rail on-navy" aria-label="Application">
            <div className="rail-inner">
              <Wordmark />
              <PrimaryNav />
              <RailFooter me={me} />
            </div>
          </aside>
          <header className="app-topbar on-navy">
            <Wordmark compact />
            <NavDrawer me={me} />
          </header>
          <main id="main" tabIndex={-1} className="operate-main">
            <div className="shell">
              <RouteSuspense>
              <Outlet />
            </RouteSuspense>
            </div>
          </main>
        </div>
      )}
    </SessionGate>
  );
}

/** Full-bleed stage for the Wrapped story and monthly report: a slim bar, no rail. */
export function StageLayout() {
  return (
    <SessionGate>
      {() => (
        <div className="stage">
          <SkipLink />
          <header className="stage-bar">
            <Wordmark compact />
            <ThemeMenu side="bottom" />
          </header>
          <main id="main" tabIndex={-1} className="stage-main">
            <RouteSuspense>
              <Outlet />
            </RouteSuspense>
          </main>
        </div>
      )}
    </SessionGate>
  );
}

/** Setup and sign-in: one centred sheet under the wordmark. */
export function AuthLayout() {
  return (
    <div className="auth">
      <SkipLink />
      <header className="auth-head">
        <span className="wordmark-static">
          <span className="wordmark-mark" aria-hidden="true">ODW</span>
          <span className="wordmark-name">Open Developer Wrapped</span>
        </span>
      </header>
      <main id="main" tabIndex={-1} className="auth-sheet">
        <RouteSuspense>
              <Outlet />
            </RouteSuspense>
      </main>
    </div>
  );
}

/** Public pages: no session, no app chrome. */
export function PublicLayout() {
  return (
    <main id="main" tabIndex={-1} className="public-main">
      <RouteSuspense>
        <PublicPage />
      </RouteSuspense>
    </main>
  );
}

/**
 * Public lookup (/lookup, /lookup/:provider/:login and the erasure page /privacy/erasure): no session, no app chrome,
 * like the public page.
 */
export function LookupLayout({ page }: { page: "form" | "report" | "erasure" }) {
  return (
    <main id="main" tabIndex={-1} className="public-main">
      <RouteSuspense>{page === "form" ? <LookupFormPage /> : page === "report" ? <LookupReportPage /> : <ErasurePage />}</RouteSuspense>
    </main>
  );
}

/**
 * A signed-in public user's pages and published reports (OAuth sign-in on, P2): /me, /me/report/:year, /me/settings
 * and /u/:slug. No app chrome, like the lookup.
 */
export function MeLayout({ page }: { page: keyof typeof ME_PAGES }) {
  const Page = ME_PAGES[page];
  return (
    <main id="main" tabIndex={-1} className="public-main">
      <RouteSuspense>
        <Page />
      </RouteSuspense>
    </main>
  );
}

/** The page title bar of an operate screen: Fraunces h1, optional meta, controls and actions. */
export function PageHeader({
  title,
  meta,
  controls,
  actions,
}: {
  title: ReactNode;
  meta?: ReactNode;
  controls?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="page-header">
      <div className="page-header-title">
        <h1>{title}</h1>
        {meta != null && <div className="page-header-meta">{meta}</div>}
      </div>
      {controls != null && <div className="page-header-controls">{controls}</div>}
      {actions != null && <div className="page-header-actions">{actions}</div>}
    </header>
  );
}
