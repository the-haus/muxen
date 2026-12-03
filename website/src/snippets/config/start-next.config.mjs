// next.config.mjs: isolate the routes that run FFmpeg, so they get the threaded build.
const isolation = [
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "Cross-Origin-Embedder-Policy", value: "require-corp" },
];

const nextConfig = {
  async headers() {
    return [{ source: "/editor/:path*", headers: isolation }];
  },
};

export default nextConfig;
