import type { NextConfig } from "next";

const config: NextConfig = {
  // the workspace's own packages are TypeScript sources, compiled with the app
  transpilePackages: ["@daruma/abi", "@daruma/brand", "@daruma/verify"],
  reactStrictMode: true,
  poweredByHeader: false,
};

export default config;
