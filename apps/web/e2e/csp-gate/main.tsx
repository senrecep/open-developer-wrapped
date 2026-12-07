// Test-only page (built when ODW_E2E_GATE=1): mounts the Base UI wrappers and NumberFlow under the real server CSP,
// so 26-csp-gate.spec.ts can prove they inject nothing the policy refuses.
import NumberFlow from "@number-flow/react";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../../src/ui";
import { Menu, MenuItem, Popover, Tabs } from "../../src/ui/primitives";

function Gate() {
  const [n, setN] = useState(1200);
  const [picked, setPicked] = useState("none");
  return (
    <main id="main" className="shell stack">
      <h1>CSP gate</h1>
      <Tabs
        label="Gate tabs"
        tabs={[
          { value: "one", label: "One", content: <p>First panel</p> },
          { value: "two", label: "Two", content: <p>Second panel</p> },
        ]}
      />
      <Menu trigger="Open menu">
        <MenuItem onClick={() => setPicked("alpha")}>Alpha</MenuItem>
        <MenuItem onClick={() => setPicked("beta")}>Beta</MenuItem>
      </Menu>
      <p data-picked="">{picked}</p>
      <Popover trigger="Open popover" title="Gate popover">
        <p>Popover body</p>
      </Popover>
      <p>
        <NumberFlow value={n} data-gate-number="" />
      </p>
      <button type="button" className="btn" onClick={() => setN((v) => v + 337)}>
        Bump
      </button>
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");
createRoot(root).render(
  <StrictMode>
    <Gate />
  </StrictMode>,
);
