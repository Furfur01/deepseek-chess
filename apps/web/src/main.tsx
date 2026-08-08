import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { LanAccessGate } from "./components/LanAccessGate";
import "./styles.css";

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <LanAccessGate>
      <App />
    </LanAccessGate>
  </StrictMode>,
);
