import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  serverExternalPackages: ['node:sqlite', 'exceljs'],
  images: {
    unoptimized: true,
  },
};

export default nextConfig;
