import type { MetadataRoute } from 'next';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: '*',
        allow: ['/', '/explore', '/b/', '/about', '/contact', '/support', '/privacy', '/terms'],
        disallow: ['/api/', '/manager', '/staff', '/accountant', '/rider', '/super-admin', '/customer'],
      },
    ],
    sitemap: 'https://hospitalityos.ng/sitemap.xml',
  };
}
