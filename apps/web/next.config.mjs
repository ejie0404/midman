// Topology (Phase 4): same-origin API proxy.
//
// The browser talks to the API through this Next.js rewrite so the session
// cookie set by /auth/verify is FIRST-PARTY (Origin === the web app). Set the
// server-side upstream with MIDMAN_API_INTERNAL_URL (preferred: an internal
// service address) or NEXT_PUBLIC_API_URL. The client base defaults to "/api"
// (see lib/api.ts) so every fetch is same-origin and `credentials: include`
// cookies flow without a CORS preflight.
//
// If the deployment must keep a SEPARATE API origin (no rewrite possible), the
// API MUST answer CORS with `Access-Control-Allow-Origin: <web origin>` (not
// "*") and `Access-Control-Allow-Credentials: true`, and the web MUST call the
// absolute origin directly (NEXT_PUBLIC_API_URL) with credentials include.
// Cookie attributes then require SameSite=None; Secure on the API origin.

import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_API_ORIGIN = "http://localhost:3001";

function apiOrigin() {
  const raw = process.env.MIDMAN_API_INTERNAL_URL || process.env.NEXT_PUBLIC_API_URL || DEFAULT_API_ORIGIN;
  return raw.trim().replace(/\/+$/, "");
}

// Next's dev runtime (React Fast Refresh) evaluates code with eval(), so only
// the dev server gets 'unsafe-eval'. Production never does.
const SCRIPT_SRC =
  process.env.NODE_ENV === "development"
    ? "script-src 'self' 'unsafe-inline' 'unsafe-eval'"
    : "script-src 'self' 'unsafe-inline'";

// Security headers for every page. The app asks users to sign financial
// actions, so framing is forbidden outright (clickjacking). CSP keeps scripts
// same-origin; 'unsafe-inline' is needed for Next's inline bootstrap and the
// inline style attributes. connect-src allows https/wss for wallet RPCs.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  SCRIPT_SRC,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self' https: wss:",
  // WalletConnect domain verification runs in an iframe.
  "frame-src https://verify.walletconnect.org https://verify.walletconnect.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: CONTENT_SECURITY_POLICY },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
];

/** @type {import("next").NextConfig} */
const config = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Standalone output for the container image (deploy/docker/web.Dockerfile).
  // The tracing root is the monorepo root so workspace packages
  // (@midman/chain, shared, api-client) are traced into the standalone bundle.
  output: "standalone",
  outputFileTracingRoot: path.join(path.dirname(fileURLToPath(import.meta.url)), "../.."),
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${apiOrigin()}/:path*` }];
  },
};

export default config;
