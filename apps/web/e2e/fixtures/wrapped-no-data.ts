// No-data persona: nothing synced for the period; the player shows the "Connect a provider" call to action.
import type { WrappedViewModel } from "@odw/reports";

export const wrappedNoData = {
  schemaVersion: 2,
  kind: "wrapped",
  period: { start: "2025-01-01", end: "2025-12-31", label: "2025", kind: "year" },
  throughDate: "2025-12-31",
  quietYear: false,
  status: "no_data",
  noData: { title: "Nothing to wrap yet", body: "No activity was synced for 2025. Connect a code host and run a sync, then come back.", cta: { label: "Connect a provider", href: "/connections" } },
  coverage: { ratio: 0, blocking: true, note: null },
  insights: [],
  yoy: null,
  screens: [],
} satisfies WrappedViewModel;
