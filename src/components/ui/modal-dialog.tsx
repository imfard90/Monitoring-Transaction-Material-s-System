'use client';

import type * as React from 'react';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

export interface ModalDialogProps {
    /** Whether the modal is open */
    isOpen: boolean;
    /** Callback when modal is closed (e.g., clicking outside or pressing Escape) */
    onClose: () => void;
    /** Modal title */
    title?: React.ReactNode;
    /** Modal description (optional) */
    description?: React.ReactNode;
    /** Modal content */
    children: React.ReactNode;
    /** Optional sticky footer content */
    footer?: React.ReactNode;
    /** Optional max-width or custom class for the content container */
    className?: string;
    /** Optional class for the scrollable body container */
    bodyClassName?: string;
    /** Disable clicking outside to close */
    preventOutsideClose?: boolean;
}

export function ModalDialog({
    isOpen,
    onClose,
    title,
    description,
    children,
    footer,
    className,
    bodyClassName,
    preventOutsideClose = false,
}: ModalDialogProps) {
    return (
        <Dialog
            open={isOpen}
            onOpenChange={(open) => {
                if (!open) onClose();
            }}
        >
            <DialogContent
                className={cn('sm:max-w-md max-h-[90dvh] p-0 gap-0 overflow-hidden', className)}
                onInteractOutside={(event) => {
                    if (preventOutsideClose) event.preventDefault();
                }}
            >
                {(title || description) && (
                    <DialogHeader className="shrink-0 px-5 sm:px-6 pt-5 pb-4 pr-12 border-b border-border bg-muted/30">
                        {title && <DialogTitle>{title}</DialogTitle>}
                        {description && <DialogDescription>{description}</DialogDescription>}
                    </DialogHeader>
                )}
                <div
                    className={cn(
                        'flex min-h-0 flex-1 flex-col overflow-y-auto px-5 sm:px-6 py-4',
                        bodyClassName
                    )}
                >
                    {children}
                </div>
                {footer && (
                    <DialogFooter className="shrink-0 mt-0 px-5 sm:px-6 py-3.5 border-t border-border bg-muted/30">
                        {footer}
                    </DialogFooter>
                )}
            </DialogContent>
        </Dialog>
    );
}
