import type { NextConfig } from 'next';
import { loadEnvConfig } from '@next/env';
import { fileURLToPath } from 'node:url';

const workspaceRoot = fileURLToPath(new URL('../../', import.meta.url));
loadEnvConfig(workspaceRoot, process.env.NODE_ENV !== 'production');

const nextConfig: NextConfig = {
  reactStrictMode: true,
  transpilePackages: ['@twiggy-genie/shared'],
  outputFileTracingRoot: workspaceRoot,
};
export default nextConfig;
