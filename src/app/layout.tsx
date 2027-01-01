import type { Metadata } from 'next';
import { JetBrains_Mono, Plus_Jakarta_Sans } from 'next/font/google';
import { headers } from 'next/headers';
import type React from 'react';
import './css/globals.css';
import ServiceWorkerRegister from '@/app/components/service-worker/ServiceWorkerRegister';
import { A11yAuditor } from '@/components/a11y/A11yAuditor';
import { WebVitalsReporter } from '@/components/analytics/WebVitalsReporter';
import { Providers } from './providers';

export const dynamic = 'force-dynamic';

const plusJakarta = Plus_Jakarta_Sans({
    subsets: ['latin'],
    display: 'swap',
    variable: '--font-plus-jakarta',
});

const jetbrainsMono = JetBrains_Mono({
    subsets: ['latin'],
    display: 'swap',
    variable: '--font-jetbrains-mono',
});

export const metadata: Metadata = {
    title: {
        template: "%s | Monitoring Transaction Material's System",
        default: "Monitoring Transaction Material's System",
    },
    description:
        'Sistem manajemen terintegrasi untuk pemantauan transaksi material (MTMS) secara real-time, memberikan efisiensi operasional dan visibilitas akurat.',
    icons: {
        icon: '/favicon.svg',
        apple: '/icons/apple-touch-icon.png',
    },
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
    await headers();
    return (
        <html lang="id" data-scroll-behavior="smooth" suppressHydrationWarning>
            <head>
                <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
                <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />
                <link rel="manifest" href="/manifest.json" />
                <meta name="theme-color" content="#1e40af" media="(prefers-color-scheme: light)" />
                <meta name="theme-color" content="#020617" media="(prefers-color-scheme: dark)" />
            </head>
            <body
                className={`${plusJakarta.className} ${plusJakarta.variable} ${jetbrainsMono.variable} antialiased`}
            >
                <Providers>
                    <A11yAuditor />
                    <ServiceWorkerRegister />
                    <WebVitalsReporter />
                    {children}
                </Providers>
            </body>
        </html>
    );
}
