import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
    return twMerge(clsx(inputs));
}

/** Strips non-digit characters so qty text inputs stay purely numeric without scroll-wheel stepping. */
export function sanitizeDigits(value: string): string {
    return value.replace(/\D+/g, '');
}
