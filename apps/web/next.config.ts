import type { NextConfig } from 'next';
import { loadEnvConfig } from '@next/env';
import { fileURLToPath } from 'node:url';

loadEnvConfig(
  fileURLToPath(new URL('../../', import.meta.url)),
  process.env.NODE_ENV !== 'production',
);

const nextConfig: NextConfig = { reactStrictMode: true };
export default nextConfig;
