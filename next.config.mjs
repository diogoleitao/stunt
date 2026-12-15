/** @type {import('next').NextConfig} */
const nextConfig = {
  // Next 16.3+ otherwise writes managed blocks into AGENTS.md on every
  // `next dev` run, agent rules and upgrade reminders, each under its own
  // setting; the repo keeps AGENTS.md hand-written.
  agentRules: false,
  experimental: {
    agentUpgrade: false,
  },
}

export default nextConfig
