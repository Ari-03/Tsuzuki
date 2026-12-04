// Vite config for the web UI. Always run through `bun --bun vite`, so server code
// (bun:sqlite) runs on bun (DESIGN section 2, trap 1). Loopback only, fixed port.
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	server: {
		host: "127.0.0.1",
		port: Number(process.env.TSUZUKI_UI_PORT ?? 4777),
		strictPort: true,
	},
	plugins: [tailwindcss(), tanstackStart(), viteReact()],
});
