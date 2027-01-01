'use client';

import * as React from 'react';
import { cn } from '@/lib/utils';

export interface FloatingInputProps extends React.InputHTMLAttributes<HTMLInputElement> {
    label: string;
    error?: string;
    startIcon?: React.ReactNode;
    endIcon?: React.ReactNode;
    containerClassName?: string;
    labelBg?: string;
}

const FloatingInput = React.forwardRef<HTMLInputElement, FloatingInputProps>(
    (
        {
            className,
            containerClassName,
            type = 'text',
            label,
            error,
            startIcon,
            endIcon,
            labelBg: _labelBg = 'bg-card',
            id: explicitId,
            value,
            defaultValue,
            disabled,
            readOnly,
            onFocus,
            onBlur,
            onChange,
            ...props
        },
        ref
    ) => {
        const generatedId = React.useId();
        const inputId = explicitId || `floating-input-${generatedId}`;
        const errorId = `${inputId}-error`;

        const handleFocus = (e: React.FocusEvent<HTMLInputElement>) => {
            onFocus?.(e);
        };

        const handleBlur = (e: React.FocusEvent<HTMLInputElement>) => {
            onBlur?.(e);
        };

        const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
            onChange?.(e);
        };

        return (
            <div className={cn('space-y-1.5 w-full', containerClassName)}>
                <label
                    htmlFor={inputId}
                    className={cn(
                        'block text-xs font-semibold text-foreground select-none',
                        error && 'text-destructive'
                    )}
                >
                    {label}
                </label>

                <div
                    className={cn(
                        'flex items-center w-full h-11 rounded-lg border transition-colors duration-150',
                        'bg-background hover:border-primary/60',
                        'focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/20',
                        error
                            ? 'border-destructive focus-within:border-destructive focus-within:ring-destructive/20'
                            : 'border-input',
                        (disabled || readOnly) &&
                            'opacity-80 bg-muted/50 hover:border-input cursor-not-allowed'
                    )}
                >
                    {startIcon ? (
                        <span
                            className="pl-3 pr-1 flex items-center justify-center text-muted-foreground pointer-events-none select-none shrink-0"
                            aria-hidden="true"
                        >
                            {startIcon}
                        </span>
                    ) : null}

                    <input
                        {...props}
                        ref={ref}
                        id={inputId}
                        type={type}
                        value={value}
                        defaultValue={defaultValue}
                        disabled={disabled}
                        readOnly={readOnly}
                        data-floating-input="true"
                        placeholder={props.placeholder ?? label}
                        onFocus={handleFocus}
                        onBlur={handleBlur}
                        onChange={handleChange}
                        aria-invalid={Boolean(error)}
                        aria-describedby={error ? errorId : undefined}
                        className={cn(
                            'block w-full h-full bg-transparent text-sm text-foreground font-medium placeholder:text-muted-foreground placeholder:font-normal',
                            'border-none outline-none ring-0 shadow-none',
                            'focus:outline-none focus:ring-0 focus:border-none focus-visible:outline-none focus-visible:ring-0 focus-visible:border-none',
                            'disabled:cursor-not-allowed read-only:cursor-default',
                            startIcon ? 'pl-2' : 'pl-3.5',
                            endIcon ? 'pr-2' : 'pr-3.5',
                            className
                        )}
                    />

                    {endIcon ? (
                        <div className="pr-2.5 pl-1 flex items-center justify-center shrink-0">
                            {endIcon}
                        </div>
                    ) : null}
                </div>

                {error ? (
                    <p id={errorId} role="alert" className="text-xs font-medium text-destructive">
                        {error}
                    </p>
                ) : null}
            </div>
        );
    }
);

FloatingInput.displayName = 'FloatingInput';

export { FloatingInput };
