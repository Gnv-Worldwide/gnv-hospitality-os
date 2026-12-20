import type { Metadata, Viewport } from 'next';
import './globals.css';
import { ThemeProvider } from '@/components/ui/ThemeProvider';
import { CustomerCartProvider } from '@/components/customer/CartContext';
import { PwaRegistrar } from '@/components/ui/PwaRegistrar';
import { BRAND_ASSETS } from '@/lib/brand/assets';

export const metadata: Metadata = {
  title: 'HOSPITALITY OS — Multi-Tenant Hotel, Restaurant, Bar, Lounge & Club Platform',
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

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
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
