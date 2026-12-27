import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import './globals.css';
import { ThemeProvider } from '@/components/ui/ThemeProvider';
import { CustomerCartProvider } from '@/components/customer/CartContext';
import { PwaRegistrar } from '@/components/ui/PwaRegistrar';
import { BRAND_ASSETS } from '@/lib/brand/assets';

export const metadata: Metadata = {
  title: 'GNV Hospitality OS — Multi-Tenant Hotel, Restaurant, Bar, Lounge & Club Platform',
  description:
    'Commercial-grade hospitality operations, automated department routing, loss prevention, inventory control, and offline-capable POS.',
  manifest: '/manifest.webmanifest',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: BRAND_ASSETS.shortName,
  },
  icons: {
    icon: [
      { url: BRAND_ASSETS.pwaIcons.icon16, sizes: '16x16', type: 'image/png' },
      { url: BRAND_ASSETS.pwaIcons.icon32, sizes: '32x32', type: 'image/png' },
      { url: BRAND_ASSETS.pwaIcons.icon48, sizes: '48x48', type: 'image/png' },
      { url: BRAND_ASSETS.pwaIcons.icon192, sizes: '192x192', type: 'image/png' },
    ],
    shortcut: BRAND_ASSETS.favicon,
    apple: [{ url: BRAND_ASSETS.pwaIcons.appleTouch, sizes: '180x180', type: 'image/png' }],
  },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: BRAND_ASSETS.colors.navyPrimary,
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Reading request headers triggers dynamic SSR so Next.js injects the middleware CSP nonce onto script tags.
  const requestHeaders = await headers();
  const nonce = requestHeaders.get('x-nonce') || undefined;
  return (
    <html lang="en" className="dark" data-csp-nonce={nonce ? 'active' : undefined} suppressHydrationWarning>
      <body>
        <ThemeProvider>
          <CustomerCartProvider>
            {children}
            <PwaRegistrar />
          </CustomerCartProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
