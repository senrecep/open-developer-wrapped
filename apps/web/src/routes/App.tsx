import { Navigate, Route, Routes } from "react-router";
import { AboutDataScreen } from "../screens/AboutDataScreen";
import { ConnectionsScreen } from "../screens/ConnectionsScreen";
import { DataSettingsScreen } from "../screens/DataSettingsScreen";
import { DashboardScreen } from "../screens/DashboardScreen";
import { IdentityScreen } from "../screens/IdentityScreen";
import { LoginScreen } from "../screens/LoginScreen";
import { ReposScreen } from "../screens/ReposScreen";
import { SecuritySettingsScreen } from "../screens/SecuritySettingsScreen";
import { SetupScreen } from "../screens/SetupScreen";
import { SyncScreen } from "../screens/SyncScreen";
import { ShareScreen } from "../share/ShareScreen";
import { MonthlyReportScreen, WrappedListScreen, WrappedReportScreen } from "../wrapped/WrappedRoutes";

export function App() {
  return (
    <main className="shell">
      <Routes>
        <Route path="/" element={<DashboardScreen />} />
        <Route path="/setup" element={<SetupScreen />} />
        <Route path="/login" element={<LoginScreen />} />
        <Route path="/connections" element={<ConnectionsScreen />} />
        <Route path="/sync" element={<SyncScreen />} />
        <Route path="/repos" element={<ReposScreen />} />
        <Route path="/identity" element={<IdentityScreen />} />
        <Route path="/about-data" element={<AboutDataScreen />} />
        <Route path="/settings/data" element={<DataSettingsScreen />} />
        <Route path="/settings/security" element={<SecuritySettingsScreen />} />
        <Route path="/wrapped" element={<WrappedListScreen />} />
        <Route path="/wrapped/:reportId" element={<WrappedReportScreen />} />
        <Route path="/wrapped/:reportId/share" element={<ShareScreen />} />
        <Route path="/reports/monthly/:yyyyMm" element={<MonthlyReportScreen />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </main>
  );
}
