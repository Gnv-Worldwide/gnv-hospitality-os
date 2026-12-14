import type { Metadata, Viewport } from 'next';
import './globals.css';
import { ThemeProvider } from '@/components/ui/ThemeProvider';
import { CustomerCartProvider } from '@/components/customer/CartContext';

export const metadata: Metadata = {
  title: 'HOSPITALITY OS — Multi-Tenant Hotel, Restaurant, Bar & Club Platform',
  description:
    'Commercial-grade hospitality operations, automated department routing, loss prevention, inventory control, and offline-capable POS.',
  manifest: '/manifest.webmanifest',
};

export const viewport: Viewport = {
  themeColor: '#0b1120',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <body>
        <ThemeProvider>
          <CustomerCartProvider>{children}</CustomerCartProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
