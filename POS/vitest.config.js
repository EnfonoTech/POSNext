import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [vue()],
	resolve: {
		alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
	},
	test: {
		// jsdom, not node: printInvoice's happy path prints through a real
		// iframe (printViaIframe), so it needs a document to append one to.
		environment: "jsdom",
		include: ["src/**/*.test.js"],
	},
});
