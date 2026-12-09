import { lazy } from "react";
import { Navigate, Route, Routes } from "react-router";
import { AuthLayout, LookupLayout, MeLayout, OperateLayout, PublicLayout, StageLayout } from "../components/shell";
import { readLookupMarker } from "../lookup/model";
import { readSignInMarker } from "../me/model";
import { LoginScreen } from "../screens/LoginScreen";
import { SetupScreen } from "../screens/SetupScreen";

// Operate and Stage screens load on demand; sign-in, setup and the public page never fetch them. Each screen is a
// named export, so the module is mapped to a default export for React.lazy.
const AboutDataScreen = lazy(() => import("../screens/AboutDataScreen").then((m) => ({ default: m.AboutDataScreen })));
const ConnectionsScreen = lazy(() => import("../screens/ConnectionsScreen").then((m) => ({ default: m.ConnectionsScreen })));
const DataSettingsScreen = lazy(() => import("../screens/DataSettingsScreen").then((m) => ({ default: m.DataSettingsScreen })));
const DashboardScreen = lazy(() => import("../screens/DashboardScreen").then((m) => ({ default: m.DashboardScreen })));
const IdentityScreen = lazy(() => import("../screens/IdentityScreen").then((m) => ({ default: m.IdentityScreen })));
const ReposScreen = lazy(() => import("../screens/ReposScreen").then((m) => ({ default: m.ReposScreen })));
const SecuritySettingsScreen = lazy(() => import("../screens/SecuritySettingsScreen").then((m) => ({ default: m.SecuritySettingsScreen })));
const SyncScreen = lazy(() => import("../screens/SyncScreen").then((m) => ({ default: m.SyncScreen })));
const ShareScreen = lazy(() => import("../share/ShareScreen").then((m) => ({ default: m.ShareScreen })));
const MonthlyReportScreen = lazy(() => import("../wrapped/WrappedRoutes").then((m) => ({ default: m.MonthlyReportScreen })));
const WrappedListScreen = lazy(() => import("../wrapped/WrappedRoutes").then((m) => ({ default: m.WrappedListScreen })));
const WrappedReportScreen = lazy(() => import("../wrapped/WrappedRoutes").then((m) => ({ default: m.WrappedReportScreen })));

/** ODW_PUBLIC_LOOKUP: the server marks the page; without the marker the /lookup routes do not exist. */
const LOOKUP_ENABLED = readLookupMarker().enabled;
/** OAuth sign-in: the server marks the page; without the marker the /me and /u routes do not exist. */
const SIGN_IN = readSignInMarker();

/**
 * Four layouts: Operate (rail + main column), Stage (full-bleed Wrapped story and monthly report), Auth (setup and
 * sign-in sheet) and Public (/p/:slug, no session). Paths and screen props are unchanged.
 */
export function App() {
  return (
    <Routes>
      <Route element={<OperateLayout />}>
        <Route path="/" element={<DashboardScreen />} />
        <Route path="/connections" element={<ConnectionsScreen />} />
        <Route path="/sync" element={<SyncScreen />} />
        <Route path="/repos" element={<ReposScreen />} />
        <Route path="/identity" element={<IdentityScreen />} />
        <Route path="/about-data" element={<AboutDataScreen />} />
        <Route path="/settings/data" element={<DataSettingsScreen />} />
        <Route path="/settings/security" element={<SecuritySettingsScreen />} />
        <Route path="/wrapped" element={<WrappedListScreen />} />
        <Route path="/wrapped/:reportId/share" element={<ShareScreen />} />
      </Route>
      <Route element={<StageLayout />}>
        <Route path="/wrapped/:reportId" element={<WrappedReportScreen />} />
        <Route path="/reports/monthly/:yyyyMm" element={<MonthlyReportScreen />} />
      </Route>
      <Route element={<AuthLayout />}>
        <Route path="/setup" element={<SetupScreen />} />
        <Route path="/login" element={<LoginScreen />} />
      </Route>
      <Route path="/p/:slug" element={<PublicLayout />} />
      {LOOKUP_ENABLED && <Route path="/lookup" element={<LookupLayout page="form" />} />}
      {LOOKUP_ENABLED && <Route path="/lookup/:provider/:login" element={<LookupLayout page="report" />} />}
      {LOOKUP_ENABLED && <Route path="/privacy/erasure" element={<LookupLayout page="erasure" />} />}
      {SIGN_IN.enabled && <Route path="/me" element={<MeLayout page="home" />} />}
      {SIGN_IN.enabled && <Route path="/me/settings" element={<MeLayout page="settings" />} />}
      {SIGN_IN.claims && <Route path="/me/report/:year" element={<MeLayout page="report" />} />}
      {SIGN_IN.claims && <Route path="/u/:slug" element={<MeLayout page="user" />} />}
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
