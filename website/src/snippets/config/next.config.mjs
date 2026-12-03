// Isolate only the routes that run FFmpeg: isolation also blocks cross-origin
// resources that don't opt in, which other pages may rely on.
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
