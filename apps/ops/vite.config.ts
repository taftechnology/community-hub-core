import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// The font CSS names a woff2 file and an older woff file for each face. Every browser that runs the
// console reads woff2, and the console's static server serves woff2 only, so the build keeps woff2
// and drops the older files and their CSS references.
function woff2Only(): Plugin {
  return {
    name: "ops-woff2-only",
    enforce: "post",
    generateBundle(_options, bundle) {
      for (const [name, item] of Object.entries(bundle)) {
        if (item.type !== "asset") {
          continue;
        }
        if (name.endsWith(".woff")) {
          delete bundle[name];
        } else if (name.endsWith(".css")) {
          item.source = String(item.source).replace(
            /,\s*url\([^)]*\.woff\)\s*format\(["']woff["']\)/g,
            "",
          );
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), woff2Only()],
  publicDir: false,
  build: {
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    manifest: false,
    sourcemap: false,
    cssCodeSplit: false,
    // Making a zod schema does nothing else, so a contract no screen reads is left out of the bundle.
    rollupOptions: { treeshake: { manualPureFunctions: ["z"] } },
  },
});
