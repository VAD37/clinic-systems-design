import { defineConfig } from "vite";
import { resolve } from "node:path";
import zaloMiniApp from "zmp-vite-plugin";
import react from "@vitejs/plugin-react";

// https://vitejs.dev/config/
export default () => {
  return defineConfig({
    root: "./src",
    base: "",
    plugins: [zaloMiniApp(), react()],
    build: {
      assetsInlineLimit: 0,
      target: "es2015",
    },
    resolve: {
      alias: {
        "@": "/src",
      },
    },
  });
};
// export default defineConfig({
//   envDir: ".",
//   base: "",
//   plugins: [zaloMiniApp(), react()],
//   build: {
//     assetsInlineLimit: 0,
//     target: "es2015",
//   },
//   resolve: {
//     alias: {
//       "@": resolve(__dirname, "src"),
//     },
//   },
// });
