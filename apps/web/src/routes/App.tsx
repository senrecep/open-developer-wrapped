import { Navigate, Route, Routes } from "react-router";
import { DashboardScreen } from "../screens/DashboardScreen";
import { LoginScreen } from "../screens/LoginScreen";
import { SetupScreen } from "../screens/SetupScreen";

export function App() {
  return (
    <main className="shell">
      <Routes>
        <Route path="/" element={<DashboardScreen />} />
        <Route path="/setup" element={<SetupScreen />} />
        <Route path="/login" element={<LoginScreen />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </main>
  );
}
