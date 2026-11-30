// One id per build, inlined into the client bundle (NEXT_PUBLIC_BUILD_ID) and served by
// /api/version -- UpdateBanner compares the two to tell an open tab it is stale.
// Set on process.env first so every config evaluation in a build sees the same value.
process.env.NEXT_PUBLIC_BUILD_ID ||= process.env.VERCEL_GIT_COMMIT_SHA || String(Date.now())

/** @type {import('next').NextConfig} */
const nextConfig = {
  images: {
    unoptimized: true,
  },
  env: {
    INSTALLATION_SCRIPT_URL: process.env.INSTALLATION_SCRIPT_URL,
    INSTALLATION_SHEET_ID: process.env.INSTALLATION_SHEET_ID,
    REORDER_SCRIPT_URL: process.env.REORDER_SCRIPT_URL,
    IMS_SHEET_ID: process.env.IMS_SHEET_ID,
    INDENT_SCRIPT_URL: process.env.INDENT_SCRIPT_URL,
    IMS_SCRIPT_URL: process.env.IMS_SCRIPT_URL,
  },
}

export default nextConfig
