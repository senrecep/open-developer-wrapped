import { Navigate, Route, Routes } from "react-router";
import { ConnectionsScreen } from "../screens/ConnectionsScreen";
import { DashboardScreen } from "../screens/DashboardScreen";
import { LoginScreen } from "../screens/LoginScreen";
import { SetupScreen } from "../screens/SetupScreen";
import { SyncScreen } from "../screens/SyncScreen";

export function App() {
  return (
    <main className="shell">
      <Routes>
        <Route path="/" element={<DashboardScreen />} />
        <Route path="/setup" element={<SetupScreen />} />
        <Route path="/login" element={<LoginScreen />} />
        <Route path="/connections" element={<ConnectionsScreen />} />
        <Route path="/sync" element={<SyncScreen />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </main>
  );
}
