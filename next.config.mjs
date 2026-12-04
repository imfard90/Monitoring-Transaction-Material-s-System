import { withSerwist } from '@serwist/turbopack';

/** @type {import('next').NextConfig} */
const nextConfig = {
    reactStrictMode: true,
    serverExternalPackages: ['pdfjs-dist', 'playwright', 'playwright-core'],
    async redirects() {
        return [
            { source: '/apps/out-sap', destination: '/form/out-sap', permanent: true },
            { source: '/apps/rekon-intech', destination: '/form/rekon-intech', permanent: true },
            { source: '/apps/rekon-lensa', destination: '/form/rekon-lensa', permanent: true },
            {
                source: '/apps/return-material',
                destination: '/form/return-material',
                permanent: true,
            },
            {
                source: '/user-profile',
                destination: '/management/user-profile',
                permanent: true,
            },
            {
                source: '/favicon.ico',
                destination: '/favicon.svg',
                permanent: false,
            },
        ];
    },
    async headers() {
        const securityHeaders = [
            { key: 'X-Content-Type-Options', value: 'nosniff' },
            { key: 'X-Frame-Options', value: 'DENY' },
            { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
            {
                key: 'Permissions-Policy',
                value: 'camera=(), microphone=(), geolocation=()',
            },
            ...(process.env.NODE_ENV === 'production'
                ? [
                      {
                          key: 'Strict-Transport-Security',
                          value: 'max-age=31536000; includeSubDomains',
                      },
                  ]
                : []),
        ];

        return [
            {
                source: '/:path*',
                headers: securityHeaders,
            },
            {
                // Aset gambar statis dipertahankan di cache lokal browser sampai pengguna menghapus cache
                source: '/images/:path*',
                headers: [
                    {
                        key: 'Cache-Control',
                        value: 'public, max-age=31536000, immutable',
                    },
                ],
            },
            {
                source: '/favicon.svg',
                headers: [
                    {
                        key: 'Cache-Control',
                        value: 'public, max-age=31536000, immutable',
                    },
                ],
            },
        ];
    },
    images: {
        formats: ['image/avif', 'image/webp'],
        contentDispositionType: 'attachment',
        remotePatterns: [
            {
                protocol: 'https',
                hostname: '**',
            },
        ],
    },
    experimental: {
        optimizePackageImports: [
            '@iconify/react',
            'lucide-react',
            'date-fns',
            '@tanstack/react-query',
            '@tanstack/react-table',
            'framer-motion',
        ],
    },
};

export default withSerwist(nextConfig);
