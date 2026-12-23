import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createClient } from "@feltdb/feltkit/client";
import { FeltKitProvider } from "@feltdb/feltkit/react";
import { App } from "./App";
import "./style.css";

createRoot(document.getElementById("root")!).render(<StrictMode><FeltKitProvider client={createClient()}><App /></FeltKitProvider></StrictMode>);
