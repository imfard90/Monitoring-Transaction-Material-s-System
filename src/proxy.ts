import { type NextRequest, NextResponse } from 'next/server';

function createEnforcedCsp(nonce: string): string {
    const isDevelopment = process.env.NODE_ENV === 'development';
    // CSP reporting dinonaktifkan secara default di produksi untuk mengeliminasi ribuan
    // laporan noise dari ekstensi browser klien. Dapat diaktifkan saat masa audit keamanan
    // dengan menyetel ENABLE_CSP_REPORTING=true di environment server.
    const isReportingEnabled = process.env.ENABLE_CSP_REPORTING === 'true';

    return [
        "default-src 'self'",
        `script-src 'self' 'nonce-${nonce}' https://challenges.cloudflare.com${isDevelopment ? " 'unsafe-eval'" : ''}`,
        "style-src 'self' 'unsafe-inline' https://challenges.cloudflare.com",
        "img-src 'self' data: blob: https:",
        "font-src 'self' data:",
        "connect-src 'self' https://challenges.cloudflare.com",
        'frame-src https://challenges.cloudflare.com',
        ...(isReportingEnabled ? ['report-uri /api/csp-report'] : []),
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
        ...(process.env.NODE_ENV === 'production' ? ['upgrade-insecure-requests'] : []),
    ].join('; ');
}

/**
 * Bangun redirect URL yang kompatibel dengan reverse proxy (Nginx).
 * Mencegah redirect keliru mengarah ke loopback internal (http://127.0.0.1:8000).
 */
function getRedirectUrl(targetPath: string, request: NextRequest): URL {
    const forwardedHost =
        request.headers.get('x-forwarded-host') ||
        request.headers.get('host') ||
        request.nextUrl.host;
    const forwardedProto =
        request.headers.get('x-forwarded-proto') ||
        (request.nextUrl.protocol ? request.nextUrl.protocol.replace(':', '') : 'https');
    return new URL(targetPath, `${forwardedProto}://${forwardedHost}`);
}

export async function proxy(request: NextRequest) {
    const isAuthRoute = request.nextUrl.pathname.startsWith('/auth');
    const isApiRoute = request.nextUrl.pathname.startsWith('/api');
    const isPublicRoute = request.nextUrl.pathname.startsWith('/live-stock');
    const isPublicStaticRoute = request.nextUrl.pathname.match(/\.(.*)$/);

    // CSP is applied to page requests only; APIs have their own response contracts.
    if (isApiRoute || isPublicStaticRoute) {
        return NextResponse.next();
    }

    const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
    const csp = createEnforcedCsp(nonce);
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set('x-nonce', nonce);
    requestHeaders.set('Content-Security-Policy', csp);

    const nextResponse = () => {
        const response = NextResponse.next({ request: { headers: requestHeaders } });
        response.headers.set('Content-Security-Policy', csp);
        response.headers.set(
            'Cache-Control',
            'private, no-cache, no-store, max-age=0, must-revalidate'
        );
        return response;
    };

    // Periksa keberadaan cookie sesi: pastikan cookie ada dan memiliki token tidak kosong
    const sessionToken =
        request.cookies.get('__Secure-better-auth.session_token')?.value ||
        request.cookies.get('better-auth.session_token')?.value;
    const hasSessionCookie = Boolean(sessionToken && sessionToken.trim().length > 0);

    // Halaman publik tanpa login (live stock) tetap bisa diakses tanpa sesi
    if (isPublicRoute && !hasSessionCookie) {
        return nextResponse();
    }

    // Jangan redirect route auth (/auth/login, /auth/register, dsb) ke '/' hanya karena ada cookie string.
    // Keberadaan cookie tidak menjamin keabsahan sesi (bisa saja expired atau di-revoke).
    // Me-redirect ke '/' di sini memicu infinite redirect loop (ERR_TOO_MANY_REDIRECTS)
    // saat getPageSessionUser() melempar AuthenticationError dan me-redirect ke /auth/login.
    if (isAuthRoute) {
        const response = nextResponse();
        // Jika diarahkan karena sesi expired/invalid/anomali, bersihkan cookie basi dari browser
        const reasonParam = request.nextUrl.searchParams.get('reason');
        if (
            reasonParam === 'idle' ||
            reasonParam === 'expired' ||
            reasonParam === 'anomaly' ||
            reasonParam === 'hijack_prevented'
        ) {
            response.cookies.delete('better-auth.session_token');
            response.cookies.delete('__Secure-better-auth.session_token');
        }
        return response;
    }

    // Jika belum login dan mencoba mengakses route terproteksi selain auth (misal '/')
    if (!hasSessionCookie) {
        const response = NextResponse.redirect(getRedirectUrl('/auth/login', request));
        response.headers.set('Content-Security-Policy', csp);
        response.headers.set(
            'Cache-Control',
            'private, no-cache, no-store, max-age=0, must-revalidate'
        );
        return response;
    }

    return nextResponse();
}

export const config = {
    // Hanya jalankan middleware untuk root (/) dan seluruh route selain assets (favicon, images, dsb)
    matcher: [
        '/((?!api|_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
    ],
};
