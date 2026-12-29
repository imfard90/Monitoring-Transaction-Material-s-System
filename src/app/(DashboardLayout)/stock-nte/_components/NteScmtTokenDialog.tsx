'use client';

import {
    AlertTriangle,
    CheckCircle2,
    KeyRound,
    Loader2,
    RefreshCw,
    ShieldCheck,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { updateScmtTokenAndSyncAction } from '@/app/(DashboardLayout)/_actions/nte-scmt-sync-actions';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Textarea } from '@/components/ui/textarea';
import { formatDateId } from '@/lib/formatters';

interface JwtClientPreview {
    validFormat: boolean;
    ownerLabel: string | null;
    warehouseId: number | null;
    roleId: number | null;
    schemeLogin: string | null;
    iatIso: string | null;
    expIso: string | null;
    ttlMinutes: number | null;
}

const INVALID_JWT_PREVIEW: JwtClientPreview = {
    validFormat: false,
    ownerLabel: null,
    warehouseId: null,
    roleId: null,
    schemeLogin: null,
    iatIso: null,
    expIso: null,
    ttlMinutes: null,
};

function decodeJwtClientPreview(raw: string): JwtClientPreview | null {
    let cleaned = raw.trim();
    if (!cleaned) return null;
    if (
        (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
        (cleaned.startsWith("'") && cleaned.endsWith("'"))
    ) {
        cleaned = cleaned.slice(1, -1).trim();
    }
    if (/^bearer\s+/i.test(cleaned)) {
        cleaned = cleaned.replace(/^bearer\s+/i, '').trim();
    }
    cleaned = cleaned.replace(/\s+/g, '');

    const parts = cleaned.split('.');
    if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) {
        return INVALID_JWT_PREVIEW;
    }

    try {
        const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
        const binary = atob(padded);
        const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
        const decoded = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;

        const iatSec = typeof decoded.iat === 'number' ? decoded.iat : null;
        const expSec = typeof decoded.exp === 'number' ? decoded.exp : null;
        const ttlMinutes =
            iatSec && expSec && expSec > iatSec ? Math.round((expSec - iatSec) / 60) : null;
        return {
            validFormat: true,
            ownerLabel:
                typeof decoded.warehouse_owner_value === 'string'
                    ? decoded.warehouse_owner_value
                    : null,
            warehouseId: typeof decoded.warehouse_id === 'number' ? decoded.warehouse_id : null,
            roleId: typeof decoded.role_id === 'number' ? decoded.role_id : null,
            schemeLogin: typeof decoded.scheme_login === 'string' ? decoded.scheme_login : null,
            iatIso: iatSec && iatSec > 0 ? new Date(iatSec * 1000).toISOString() : null,
            expIso: expSec && expSec > 0 ? new Date(expSec * 1000).toISOString() : null,
            ttlMinutes,
        };
    } catch {
        return INVALID_JWT_PREVIEW;
    }
}

interface NteScmtTokenDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onJobStarted: (jobId: string) => void;
    onTokenSaved?: () => void;
}

export function NteScmtTokenDialog({
    open,
    onOpenChange,
    onJobStarted,
    onTokenSaved,
}: NteScmtTokenDialogProps) {
    const [tokenInput, setTokenInput] = useState('');
    const [syncMode, setSyncMode] = useState<'incremental' | 'full_enrich'>('incremental');
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);

    useEffect(() => {
        if (!open) {
            setTokenInput('');
            setErrorMessage(null);
            setIsSubmitting(false);
        }
    }, [open]);

    const preview = useMemo(() => decodeJwtClientPreview(tokenInput), [tokenInput]);

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!tokenInput.trim()) {
            setErrorMessage('Tempelkan Bearer Tokenx SCMT terlebih dahulu.');
            return;
        }
        if (preview && !preview.validFormat) {
            setErrorMessage('Format Tokenx tidak valid. Pastikan salinan JWT lengkap (3 bagian).');
            return;
        }

        setIsSubmitting(true);
        setErrorMessage(null);

        try {
            const res = await updateScmtTokenAndSyncAction({
                token: tokenInput,
                mode: syncMode,
                runSync: true,
            });

            if (!res.success) {
                setErrorMessage(res.error);
                return;
            }

            toast.success(
                res.tokenUpgraded
                    ? `Tokenx SCMT terverifikasi (${res.verifiedOwners.join(' & ')}) dan otomatis di-upgrade ke token sesi jangka panjang.`
                    : `Tokenx SCMT terverifikasi (${res.verifiedOwners.join(' & ')}) dan disimpan terenkripsi.`
            );
            onTokenSaved?.();

            if (res.jobId) {
                onJobStarted(res.jobId);
            } else if (res.syncWarning) {
                toast.warning(res.syncWarning);
            }
            onOpenChange(false);
        } catch (err) {
            setErrorMessage(err instanceof Error ? err.message : 'Gagal memperbarui Tokenx SCMT.');
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-xl">
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2">
                        <KeyRound className="h-5 w-5 text-primary" aria-hidden="true" />
                        Perbarui Tokenx &amp; Sync SCMT
                    </DialogTitle>
                    <DialogDescription>
                        Tempel nilai JWT <code className="font-mono text-xs">Tokenx</code> dari
                        browser SCMT (<span className="font-medium">newscmt-nte.telkom.co.id</span>
                        ). Sistem akan menguji akses ke endpoint TIF &amp; CCAN sebelum menyimpan
                        secara terenkripsi (AES-256-GCM).
                    </DialogDescription>
                </DialogHeader>

                <form onSubmit={handleSubmit} className="space-y-4">
                    <div className="space-y-1.5">
                        <Label htmlFor="scmt-tokenx-input">Tokenx / Authorization Bearer</Label>
                        <Textarea
                            id="scmt-tokenx-input"
                            value={tokenInput}
                            onChange={(e) => {
                                setTokenInput(e.target.value);
                                if (errorMessage) setErrorMessage(null);
                            }}
                            placeholder="Tempel Tokenx (atau Bearer eyJhbGciOiJIUzI1NiIs...)"
                            rows={4}
                            className="font-mono text-xs break-all"
                            disabled={isSubmitting}
                            autoComplete="off"
                            spellCheck={false}
                        />
                    </div>

                    {preview?.validFormat && (
                        <div className="rounded-lg border border-border/70 bg-muted/30 p-3 text-xs space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                                <span className="font-semibold text-foreground flex items-center gap-1.5">
                                    <CheckCircle2
                                        className="h-3.5 w-3.5 text-success"
                                        aria-hidden="true"
                                    />
                                    Preview Metadata JWT
                                </span>
                                {preview.schemeLogin && (
                                    <Badge variant="outline" className="text-[10px]">
                                        {preview.schemeLogin.toUpperCase()}
                                    </Badge>
                                )}
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-muted-foreground">
                                <span>
                                    Owner:{' '}
                                    <strong className="text-foreground">
                                        {preview.ownerLabel ?? '—'}
                                    </strong>
                                </span>
                                <span>
                                    Warehouse ID:{' '}
                                    <strong className="font-mono text-foreground">
                                        {preview.warehouseId ?? '—'}
                                    </strong>
                                </span>
                                <span>
                                    Role ID:{' '}
                                    <strong className="font-mono text-foreground">
                                        {preview.roleId ?? '—'}
                                    </strong>
                                </span>
                                <span>
                                    Diterbitkan:{' '}
                                    <strong className="text-foreground">
                                        {preview.iatIso ? formatDateId(preview.iatIso) : '—'}
                                    </strong>
                                </span>
                                <span className="sm:col-span-2">
                                    Masa Berlaku:{' '}
                                    <strong className="text-foreground">
                                        {preview.expIso
                                            ? `${formatDateId(preview.expIso)}${preview.ttlMinutes ? ` (${preview.ttlMinutes} mnt — otomatis di-upgrade ke token sesi saat disimpan)` : ''}`
                                            : 'Token sesi tanpa batas exp'}
                                    </strong>
                                </span>
                            </div>
                        </div>
                    )}

                    <div className="space-y-2">
                        <Label className="text-xs font-semibold text-foreground">
                            Mode Sinkronisasi Setelah Token Tersimpan
                        </Label>
                        <RadioGroup
                            value={syncMode}
                            onValueChange={(v) =>
                                setSyncMode(v === 'full_enrich' ? 'full_enrich' : 'incremental')
                            }
                            className="grid grid-cols-1 sm:grid-cols-2 gap-2"
                        >
                            <label
                                htmlFor="scmt-mode-inc"
                                className="flex items-start gap-2.5 rounded-lg border border-border/80 p-2.5 cursor-pointer hover:bg-muted/30 transition-colors"
                            >
                                <RadioGroupItem
                                    id="scmt-mode-inc"
                                    value="incremental"
                                    className="mt-0.5"
                                />
                                <span className="text-xs leading-snug">
                                    <span className="font-semibold block text-foreground">
                                        Delta Incremental
                                    </span>
                                    <span className="text-muted-foreground">
                                        Cepat (~15-30 dtk), ambil SN baru &amp; status berubah.
                                    </span>
                                </span>
                            </label>
                            <label
                                htmlFor="scmt-mode-full"
                                className="flex items-start gap-2.5 rounded-lg border border-border/80 p-2.5 cursor-pointer hover:bg-muted/30 transition-colors"
                            >
                                <RadioGroupItem
                                    id="scmt-mode-full"
                                    value="full_enrich"
                                    className="mt-0.5"
                                />
                                <span className="text-xs leading-snug">
                                    <span className="font-semibold block text-foreground">
                                        Full Enrich
                                    </span>
                                    <span className="text-muted-foreground">
                                        Sweep penuh seluruh SN aktif, teknisi &amp; terpasang.
                                    </span>
                                </span>
                            </label>
                        </RadioGroup>
                    </div>

                    {errorMessage && (
                        <Alert variant="lighterror" className="border border-error/30">
                            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
                            <AlertTitle className="text-xs font-semibold">
                                Verifikasi Token Gagal
                            </AlertTitle>
                            <AlertDescription className="text-xs">{errorMessage}</AlertDescription>
                        </Alert>
                    )}

                    <DialogFooter className="gap-2 pt-2">
                        <Button
                            type="button"
                            variant="outline"
                            onClick={() => onOpenChange(false)}
                            disabled={isSubmitting}
                        >
                            Batal
                        </Button>
                        <Button type="submit" disabled={isSubmitting || !tokenInput.trim()}>
                            {isSubmitting ? (
                                <>
                                    <Loader2
                                        className="h-4 w-4 mr-1.5 animate-spin"
                                        aria-hidden="true"
                                    />
                                    Menguji Token &amp; Memulai Sync...
                                </>
                            ) : (
                                <>
                                    <ShieldCheck className="h-4 w-4 mr-1.5" aria-hidden="true" />
                                    <RefreshCw className="h-3.5 w-3.5 mr-1.5" aria-hidden="true" />
                                    Verifikasi, Simpan &amp; Sync
                                </>
                            )}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}
