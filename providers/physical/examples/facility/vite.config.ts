import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The foundation's pre-paint theme script is inline, which AppBoundry's content policy refuses: main.tsx applies the theme.
export default defineConfig({ plugins: [react()] });
