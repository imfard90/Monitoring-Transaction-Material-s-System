import type React from 'react';
import { cn } from '@/lib/utils';

interface AuthCardProps {
    children: React.ReactNode;
    title: string;
    description?: string;
    className?: string;
}

const AuthCard: React.FC<AuthCardProps> = ({ children, title, description, className }) => {
    return (
        <div
            className={cn(
                'w-full rounded-xl border border-border bg-card text-card-foreground shadow-xs p-5 sm:p-8',
                className
            )}
        >
            <div className={title || description ? 'text-center mb-6 sm:mb-7' : 'mb-0'}>
                {title ? (
                    <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-foreground">
                        {title}
                    </h1>
                ) : null}
                {description && (
                    <p className="text-sm text-muted-foreground mt-1.5 leading-relaxed">
                        {description}
                    </p>
                )}
            </div>
            {children}
        </div>
    );
};

export default AuthCard;
