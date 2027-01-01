import { Send } from 'lucide-react';
import type React from 'react';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';

interface ConfirmDialogProps {
    isOpen: boolean;
    onOpenChange: (open: boolean) => void;
    title: string;
    description?: string;
    onConfirm: () => void;
    loading?: boolean;
    confirmDisabled?: boolean;
    children?: React.ReactNode;
    confirmText?: string;
    cancelText?: string;
    icon?: React.ReactNode;
    variant?: 'default' | 'destructive';
}

export function ConfirmDialog({
    isOpen,
    onOpenChange,
    title,
    description,
    onConfirm,
    loading = false,
    confirmDisabled = false,
    children,
    confirmText = 'Submit Sekarang',
    cancelText = 'Kembali & Edit',
    icon = <Send size={16} />,
    variant = 'default',
}: ConfirmDialogProps) {
    return (
        <Dialog
            open={isOpen}
            onOpenChange={(open) => {
                if (!loading) {
                    onOpenChange(open);
                }
            }}
        >
            <DialogContent className="sm:max-w-150 bg-background text-foreground p-0 gap-0 max-h-[90dvh] overflow-hidden border border-border rounded-xl">
                <DialogHeader className="shrink-0 p-5 sm:p-6 pr-12 bg-muted/40 border-b border-border">
                    <DialogTitle className="text-lg sm:text-xl text-foreground">
                        {title}
                    </DialogTitle>
                    {description && (
                        <DialogDescription className="text-muted-foreground mt-1.5">
                            {description}
                        </DialogDescription>
                    )}
                </DialogHeader>

                <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6">{children}</div>

                <DialogFooter className="shrink-0 mt-0 px-5 sm:px-6 py-4 bg-muted/30 border-t border-border">
                    <Button
                        type="button"
                        variant="outline"
                        onClick={() => onOpenChange(false)}
                        disabled={loading}
                    >
                        {cancelText}
                    </Button>
                    <Button
                        type="button"
                        variant={variant === 'destructive' ? 'destructive' : 'default'}
                        onClick={onConfirm}
                        disabled={loading || confirmDisabled}
                        className="gap-2"
                    >
                        {icon}
                        {loading ? 'Memproses...' : confirmText}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
