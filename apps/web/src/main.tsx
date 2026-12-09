import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App, type InspectorBackend } from "@codec-inspector/ui";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./index.css";

function Root() {
  const [backend, setBackend] = useState<InspectorBackend | null>(null);
  useEffect(() => {
    void (async () => {
      if ("__TAURI_INTERNALS__" in window) {
        const { createTauriBackend } = await import("./tauriBackend");
        setBackend(await createTauriBackend());
      } else {
        const { createWebBackend } = await import("./webBackend");
        setBackend(createWebBackend());
      }
    })();
  }, []);
  if (!backend) return <div className="grid h-full place-items-center text-sm text-muted-foreground">Codec inspector</div>;
  return <App backend={backend} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
