// webpack 5 understands `new Worker(new URL("./worker.js", import.meta.url))` and
// `new URL("….wasm", import.meta.url)`: the worker and the modules are emitted for you.
export default {
  mode: "production",
  entry: "./src/main.js",
  output: { publicPath: "auto", clean: true },
  experiments: { topLevelAwait: true },
  devServer: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
};
