import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createClient } from "@feltdb/feltkit/client";
import { FeltKitProvider } from "@feltdb/feltkit/react";
import { initThemePreference } from "@stack-ui/react";
// The Boundry design foundation, then this application's layout. Nothing of the foundation is restyled.
import "@stack-ui/tokens/tokens.css";
import "@stack-ui/core/core.css";
import "./style.css";
import { App } from "./App";

initThemePreference();
createRoot(document.getElementById("root")!).render(<StrictMode><FeltKitProvider client={createClient()}><App /></FeltKitProvider></StrictMode>);
