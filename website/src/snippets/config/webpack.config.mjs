// webpack 5 bundles `new Worker(new URL("./worker.js", import.meta.url))` and the
// .wasm files it references on its own; the dev server only needs the headers.
export default {
  mode: "development",
  entry: "./src/main.js",
  devServer: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
};
