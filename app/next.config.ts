import type { NextConfig } from "next";

const config: NextConfig = {
  // the workspace's own packages are TypeScript sources, compiled with the app
  transpilePackages: ["@daruma/abi", "@daruma/brand", "@daruma/verify"],
  reactStrictMode: true,
  poweredByHeader: false,
  experimental: {
    // the CSS arrives inside the page instead of a round trip after it: on a mid-range phone on slow 4G that round
    // trip held the first paint about a second (F4, PRD Q5). Moving between pages is a client navigation, so the
    // CSS that is no longer cached as a file is rarely fetched twice
    inlineCss: true,
  },
};

export default config;
