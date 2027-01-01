'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { Eye, EyeOff, Loader2, Lock, Mail } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import AuthCard from '@/app/auth/components/AuthCard';
import AuthLayout from '@/app/auth/components/AuthLayout';
import TurnstileWidget from '@/app/auth/components/TurnstileWidget';
import { MfaModal } from '@/components/auth/mfa-modal';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { FloatingInput } from '@/components/ui/floating-input';
import { Label } from '@/components/ui/label';
import { ModalDialog } from '@/components/ui/modal-dialog';

import { authClient } from '@/lib/auth-client';
import { getClientDeviceFingerprint } from '@/lib/security/client-fingerprint';
import { checkDeviceAction } from '@/lib/security/mfa-actions';

const LoginSchema = z.object({
    email: z.string().min(1, 'Email wajib diisi').email('Email tidak valid'),
    password: z.string().min(1, 'Password wajib diisi'),
    remember: z.boolean(),
});

type LoginFormValues = z.infer<typeof LoginSchema>;

const LoginForm = () => {
    const router = useRouter();
    const searchParams = useSearchParams();
    const { data: session, isPending: isSessionPending } = authClient.useSession();
    const [showPassword, setShowPassword] = useState(false);
    const [errorMsg, setErrorMsg] = useState<{ type: 'error' | 'warning'; text: string } | null>(
        null
    );
    const [pendingLogin, setPendingLogin] = useState<LoginFormValues | null>(null);
    const [isRevoking, setIsRevoking] = useState(false);
    const [turnstileToken, setTurnstileToken] = useState<string>('');
    const [turnstileError, setTurnstileError] = useState<string | null>(null);
    const [mfaModalOpen, setMfaModalOpen] = useState(false);
    const [mfaMode, setMfaMode] = useState<'verify' | 'setup'>('verify');
    const [totpUri, setTotpUri] = useState<string>('');
    const [isMfaPending, setIsMfaPending] = useState(false);

    const {
        register,
        handleSubmit,
        setValue,
        watch,
        formState: { errors, isSubmitting },
    } = useForm<LoginFormValues>({
        resolver: zodResolver(LoginSchema),
        defaultValues: { email: '', password: '', remember: false },
    });

    const remember = watch('remember');

    useEffect(() => {
        const reason = searchParams.get('reason');
        if (reason === 'idle') {
            toast.info('Anda telah logout otomatis setelah 30 menit tanpa aktivitas.');
        } else if (reason === 'expired') {
            toast.info('Sesi Anda telah berakhir. Silakan masuk kembali.');
        } else if (reason === 'anomaly' || reason === 'hijack_prevented') {
            toast.error(
                'Sesi Anda dihentikan demi keamanan karena terdeteksi aktivitas dari perangkat atau lokasi berbeda.'
            );
            setErrorMsg({
                type: 'error',
                text: 'Sesi sebelumnya dihentikan secara otomatis oleh sistem keamanan MTMS karena terdeteksi anomali perangkat atau lokasi. Silakan masuk kembali.',
            });
        }
    }, [searchParams]);

    // Jika user sudah memiliki sesi valid aktif di database/server, alihkan ke dashboard utama
    // KECUALI jika diarahkan ke halaman login karena logout, sesi expired, idle, anomali, atau sedang proses MFA
    useEffect(() => {
        const reason = searchParams.get('reason');
        if (
            reason === 'idle' ||
            reason === 'expired' ||
            reason === 'anomaly' ||
            reason === 'hijack_prevented'
        ) {
            return;
        }
        if (isMfaPending || mfaModalOpen) {
            return;
        }
        const userTwoFactor = (session?.user as { twoFactorEnabled?: boolean } | undefined)
            ?.twoFactorEnabled;
        if (!isSessionPending && session?.user && userTwoFactor === true) {
            router.replace('/');
        }
    }, [isSessionPending, session, router, searchParams, isMfaPending, mfaModalOpen]);

    const handleTurnstileToken = useCallback((token: string) => {
        setTurnstileToken(token);
        setTurnstileError(null);
    }, []);

    const handleTurnstileExpire = useCallback(() => {
        setTurnstileToken('');
    }, []);

    const handleTurnstileError = useCallback((code: string) => {
        setTurnstileToken('');
        setTurnstileError(
            'Verifikasi keamanan gagal dimuat. Silakan muat ulang halaman untuk mencoba lagi.'
        );
        // `code` is intentionally not surfaced to end-users to avoid leaking
        // internal Cloudflare error families.
        if (process.env.NODE_ENV !== 'production') {
            console.warn('[Turnstile] widget error', code);
        }
    }, []);

    const onSubmit = async (data: LoginFormValues) => {
        setErrorMsg(null);

        // 0. Cloudflare Turnstile — server-side validation.
        //    Fail-closed: missing token or failed verification blocks login.
        if (!turnstileToken) {
            setErrorMsg({
                type: 'error',
                text: 'Mohon selesaikan verifikasi keamanan (CAPTCHA) terlebih dahulu.',
            });
            return;
        }

        try {
            // 1. Lakukan pre-check terlebih dahulu
            const { precheckLogin } = await import('./_actions/login-actions');
            const precheck = await precheckLogin(data.email, turnstileToken);

            if (precheck.status === 'turnstile_failed') {
                setErrorMsg({
                    type: 'error',
                    text: 'Verifikasi keamanan gagal. Silakan coba lagi.',
                });
                setTurnstileToken('');
                const resetFn = (window as unknown as { __turnstileReset?: () => void })
                    .__turnstileReset;
                resetFn?.();
                return;
            }
            if (precheck.status === 'not_found') {
                setErrorMsg({ type: 'error', text: 'User tidak terdaftar' });
                return;
            }
            if (precheck.status === 'inactive') {
                setErrorMsg({ type: 'warning', text: 'User belum aktif / diblokir' });
                return;
            }

            if (precheck.status === 'active_session_exists') {
                setPendingLogin(data);
                return;
            }

            // 2. Lanjut ke otentikasi Better Auth
            setIsMfaPending(true);
            const result = await authClient.signIn.email({
                email: data.email,
                password: data.password,
                rememberMe: data.remember,
                fetchOptions: { headers: { 'x-captcha-response': turnstileToken } },
            });

            if (result.error) {
                setIsMfaPending(false);
                if (result.error.code === 'EMAIL_NOT_VERIFIED') {
                    setErrorMsg({
                        type: 'warning',
                        text: 'Email Anda belum diverifikasi. Silakan periksa inbox email Anda untuk memverifikasi akun.',
                    });
                } else {
                    setErrorMsg({
                        type: 'error',
                        text: result.error.message || 'Username dan password salah',
                    });
                }
                return;
            }

            await handleAuthSuccess(data, result);
        } catch (_err) {
            setIsMfaPending(false);
            setErrorMsg({ type: 'error', text: 'Terjadi kesalahan sistem, silakan coba lagi' });
        }
    };

    const handleAuthSuccess = async (
        data: LoginFormValues,
        result: {
            data?: {
                twoFactorRedirect?: boolean;
                user?: { twoFactorEnabled?: boolean | null };
            } | null;
        }
    ) => {
        // 1. If twoFactorRedirect is true, user is already enrolled -> open verify modal
        if (result?.data?.twoFactorRedirect) {
            setMfaMode('verify');
            setMfaModalOpen(true);
            return;
        }

        // 2. If user already has twoFactorEnabled: true in user record
        if (result?.data?.user?.twoFactorEnabled) {
            setMfaMode('verify');
            setMfaModalOpen(true);
            return;
        }

        // 3. Strict enterprise policy: all users mandatory MFA!
        // If not enrolled yet, initialize TOTP setup immediately
        try {
            const enableRes = await authClient.twoFactor.enable({
                password: data.password,
                issuer: 'MTMS',
            });

            if (enableRes.error) {
                setIsMfaPending(false);
                setErrorMsg({
                    type: 'error',
                    text:
                        'Gagal inisialisasi MFA Authenticator: ' +
                        (enableRes.error.message || 'Error'),
                });
                await authClient.signOut();
                return;
            }

            if (enableRes.data && 'totpURI' in enableRes.data && enableRes.data.totpURI) {
                setTotpUri(enableRes.data.totpURI);
                setMfaMode('setup');
                setMfaModalOpen(true);
                return;
            }
        } catch (_e) {
            setIsMfaPending(false);
            setErrorMsg({ type: 'error', text: 'Gagal inisialisasi MFA Authenticator.' });
            await authClient.signOut();
            return;
        }

        // 4. Fallback: enforce device check
        const fp = await getClientDeviceFingerprint();
        const devCheck = await checkDeviceAction({
            deviceFingerprint: fp.fingerprint,
            deviceName: fp.deviceName,
        });

        if (!devCheck.success) {
            setIsMfaPending(false);
            setErrorMsg({
                type: 'error',
                text:
                    devCheck.error ||
                    'Batas maksimal 3 perangkat telah tercapai. Silakan hubungi Administrator.',
            });
            await authClient.signOut();
            return;
        }

        toast.success('Berhasil masuk');
        window.location.href = '/';
    };

    const handleRevokeAndLogin = async () => {
        if (!pendingLogin) return;
        setIsRevoking(true);
        setErrorMsg(null);

        try {
            const { revokeAllUserSessions } = await import('./_actions/login-actions');
            const revokeRes = await revokeAllUserSessions(
                pendingLogin.email,
                pendingLogin.password
            );
            if (!revokeRes.success) {
                setErrorMsg({
                    type: 'error',
                    text: 'Gagal memverifikasi kredensial saat mereset sesi aktif.',
                });
                setIsRevoking(false);
                return;
            }

            const token =
                (window as Window & { __mtmsTurnstileToken?: string }).__mtmsTurnstileToken ||
                turnstileToken;
            if (!token) {
                setErrorMsg({
                    type: 'error',
                    text: 'Silakan selesaikan verifikasi CAPTCHA kembali.',
                });
                return;
            }

            setIsMfaPending(true);
            const result = await authClient.signIn.email({
                email: pendingLogin.email,
                password: pendingLogin.password,
                rememberMe: pendingLogin.remember,
                fetchOptions: { headers: { 'x-captcha-response': token } },
            });

            if (result.error) {
                setIsMfaPending(false);
                if (result.error.code === 'EMAIL_NOT_VERIFIED') {
                    setErrorMsg({
                        type: 'warning',
                        text: 'Email Anda belum diverifikasi. Silakan periksa inbox email Anda untuk memverifikasi akun.',
                    });
                } else {
                    setErrorMsg({
                        type: 'error',
                        text: result.error.message || 'Username dan password salah',
                    });
                }
                return;
            }

            await handleAuthSuccess(pendingLogin, result);
        } catch (_err) {
            setIsMfaPending(false);
            setErrorMsg({ type: 'error', text: 'Gagal memutuskan sesi lama' });
        } finally {
            setIsRevoking(false);
            setPendingLogin(null);
        }
    };

    return (
        <AuthLayout formPosition="right">
            <AuthCard title="Masuk" description="Selamat datang kembali di MTMS">
                {errorMsg && (
                    <div
                        className={`mb-4 p-3 text-sm rounded-lg border ${
                            errorMsg.type === 'error'
                                ? 'text-destructive bg-destructive/10 border-destructive/20'
                                : 'text-warning bg-warning/10 border-warning/20 dark:text-warning dark:bg-warning/10 dark:border-warning/30'
                        }`}
                    >
                        {errorMsg.text}
                    </div>
                )}

                <form onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-4">
                    <div>
                        <FloatingInput
                            id="email"
                            type="email"
                            label="Alamat Email"
                            {...register('email')}
                            disabled={isSubmitting}
                            error={errors.email?.message}
                            startIcon={<Mail className="size-4" />}
                            autoComplete="email"
                        />
                    </div>

                    <div>
                        <FloatingInput
                            id="password"
                            type={showPassword ? 'text' : 'password'}
                            label="Kata Sandi"
                            {...register('password')}
                            disabled={isSubmitting}
                            error={errors.password?.message}
                            startIcon={<Lock className="size-4" />}
                            autoComplete="current-password"
                            endIcon={
                                <button
                                    type="button"
                                    onClick={() => setShowPassword(!showPassword)}
                                    aria-label={
                                        showPassword ? 'Sembunyikan password' : 'Tampilkan password'
                                    }
                                    className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                                >
                                    {showPassword ? (
                                        <EyeOff className="size-4" />
                                    ) : (
                                        <Eye className="size-4" />
                                    )}
                                </button>
                            }
                        />
                    </div>

                    <div className="flex flex-wrap gap-4 items-center justify-between pt-1 pb-1">
                        <div className="flex items-center gap-2">
                            <Checkbox
                                id="remember"
                                aria-label="Ingat perangkat ini"
                                checked={remember}
                                onCheckedChange={(checked) =>
                                    setValue('remember', checked as boolean)
                                }
                            />
                            <Label
                                className="font-normal text-sm cursor-pointer select-none"
                                htmlFor="remember"
                            >
                                Ingat perangkat ini
                            </Label>
                        </div>
                        <Link
                            href="/auth/forgot-password"
                            className="text-sm font-semibold text-primary hover:underline hover:text-primary/90 transition-colors"
                        >
                            Lupa Password?
                        </Link>
                    </div>

                    <TurnstileWidget
                        onToken={handleTurnstileToken}
                        onExpire={handleTurnstileExpire}
                        onError={handleTurnstileError}
                        action="login"
                        className="my-3"
                    />

                    <Button
                        type="submit"
                        className="w-full h-12 text-sm sm:text-base font-semibold tracking-wide rounded-xl shadow-md hover:shadow-lg transition-all active:scale-[0.99]"
                        disabled={isSubmitting || !turnstileToken || !!turnstileError}
                    >
                        {isSubmitting ? (
                            <>
                                <Loader2 className="size-4 animate-spin mr-2" />
                                Memverifikasi & Masuk...
                            </>
                        ) : (
                            'Masuk MTMS'
                        )}
                    </Button>
                </form>

                <div className="flex items-center gap-2 justify-center mt-6 flex-wrap">
                    <p className="text-sm text-muted-foreground">Belum punya akun?</p>
                    <Link
                        href="/auth/register"
                        className="text-sm font-medium text-primary hover:underline"
                    >
                        Daftar Sekarang
                    </Link>
                </div>
            </AuthCard>

            <ModalDialog
                isOpen={!!pendingLogin}
                onClose={() => setPendingLogin(null)}
                title="Sesi Aktif Ditemukan"
                footer={
                    <>
                        <Button
                            variant="outline"
                            onClick={() => setPendingLogin(null)}
                            disabled={isRevoking}
                        >
                            Batal
                        </Button>
                        <Button onClick={handleRevokeAndLogin} disabled={isRevoking}>
                            {isRevoking ? (
                                <>
                                    <Loader2 className="size-4 animate-spin mr-2" />
                                    Memproses...
                                </>
                            ) : (
                                'Ya, Putuskan Sesi'
                            )}
                        </Button>
                    </>
                }
            >
                <p className="text-sm text-muted-foreground">
                    Akun Anda terdeteksi masih login di perangkat atau browser lain. Apakah Anda
                    ingin memutuskan sesi tersebut dan login di sini?
                </p>
            </ModalDialog>

            <MfaModal
                isOpen={mfaModalOpen}
                onClose={async () => {
                    setMfaModalOpen(false);
                    setIsMfaPending(false);
                    await authClient.signOut();
                    setErrorMsg({
                        type: 'warning',
                        text: 'Verifikasi MFA dibatalkan. Silakan masuk kembali.',
                    });
                }}
                mode={mfaMode}
                totpUri={totpUri}
                onVerify={async (code) => {
                    const verifyRes = await authClient.twoFactor.verifyTotp({
                        code,
                    });

                    if (verifyRes.error) {
                        return {
                            success: false,
                            error:
                                verifyRes.error.message ||
                                'Kode OTP tidak valid atau telah kadaluarsa.',
                        };
                    }

                    // OTP verification passed! Enforce 3-device limit policy
                    const fp = await getClientDeviceFingerprint();
                    const devCheck = await checkDeviceAction({
                        deviceFingerprint: fp.fingerprint,
                        deviceName: fp.deviceName,
                    });

                    if (!devCheck.success) {
                        await authClient.signOut();
                        return {
                            success: false,
                            error:
                                devCheck.error ||
                                'Batas maksimal 3 perangkat telah tercapai. Silakan hubungi Administrator.',
                        };
                    }

                    return { success: true };
                }}
                onSuccess={() => {
                    setMfaModalOpen(false);
                    toast.success(
                        mfaMode === 'setup'
                            ? 'MFA Authenticator berhasil diaktifkan. Selamat datang di MTMS!'
                            : 'Verifikasi berhasil. Selamat datang di MTMS!'
                    );
                    window.location.href = '/';
                }}
            />
        </AuthLayout>
    );
};

export default function LoginPage() {
    return (
        <Suspense
            fallback={
                <AuthLayout>
                    <AuthCard title="Masuk" description="Memuat data...">
                        <div className="flex justify-center items-center py-8">
                            <Loader2 className="size-8 animate-spin text-primary" />
                        </div>
                    </AuthCard>
                </AuthLayout>
            }
        >
            <LoginForm />
        </Suspense>
    );
}
