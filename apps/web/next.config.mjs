import { createMDX } from "fumadocs-mdx/next";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const withMDX = createMDX();

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  turbopack: {
    root: path.resolve(__dirname, "../.."),
  },
  // The minifier breaks a string in one of its dependencies (tar), and the
  // chunk then fails to load
  serverExternalPackages: ["@daytona/sdk"],
  transpilePackages: [
    "@bunny-agent/core",
    "@bunny-agent/sdk",
    "@bunny-agent/sandbox-e2b",
    "@bunny-agent/sandbox-sandock",
    "@bunny-agent/sandbox-daytona",
    "kui",
  ],
  async rewrites() {
    return [
      {
        source: "/docs/:path*.mdx",
        destination: "/llms.mdx/docs/:path*",
      },
    ];
  },
};

export default withMDX(config);
