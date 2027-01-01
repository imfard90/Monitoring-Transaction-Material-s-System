'use client';

import { Icon } from '@iconify/react';
import { VisuallyHidden } from '@radix-ui/react-visually-hidden';
import { useState } from 'react';
import { useTheme } from '@/components/theme-provider';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import FullLogo from '../shared/logo/FullLogo';
import SidebarLayout from '../sidebar/Sidebar';
import NotificationBell from './NotificationBell';
import Profile from './Profile';
import Search from './Search';

const Header = () => {
    const { theme, setTheme } = useTheme();
    const [isOpen, setIsOpen] = useState(false);

    const toggleMode = () => {
        const newTheme = theme === 'light' ? 'dark' : 'light';
        // Use View Transitions API when available for smooth cross-fade
        if (
            typeof document !== 'undefined' &&
            'startViewTransition' in document &&
            !window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ) {
            (
                document as Document & { startViewTransition?: (callback: () => void) => void }
            ).startViewTransition?.(() => {
                setTheme(newTheme);
            });
        } else {
            setTheme(newTheme);
        }
    };

    return (
        <>
            <header className="sticky top-0 z-10 h-16 w-full shrink-0 bg-background/95 backdrop-blur-sm border-b border-border/80 flex items-center">
                <nav
                    aria-label="Navigasi utama"
                    className="flex justify-between items-center w-full px-4 sm:px-6 lg:px-8 max-w-full"
                >
                    {/* LEFT SECTION */}
                    <div className="flex items-center gap-2">
                        {/* Hamburger for mobile */}
                        <button
                            type="button"
                            onClick={() => setIsOpen(true)}
                            className="xl:hidden h-9 w-9 hover:text-primary hover:bg-muted text-foreground rounded-lg flex justify-center items-center cursor-pointer transition-colors"
                            aria-label="Buka menu navigasi"
                        >
                            <Icon icon="solar:hamburger-menu-linear" height={22} width={22} />
                        </button>
                        {/* Logo for mobile */}
                        <div className="xl:hidden block ml-1">
                            <FullLogo />
                        </div>
                        {/* Search (Desktop & Tablet) */}
                        <div className="hidden md:block relative">
                            <Search />
                        </div>
                    </div>

                    {/* RIGHT SECTION */}
                    <div className="flex items-center gap-1.5 sm:gap-2.5">
                        {/* Notification Bell */}
                        <NotificationBell />

                        {/* Theme Toggle */}
                        <button
                            type="button"
                            className="h-9 w-9 hover:text-primary hover:bg-muted group rounded-lg flex justify-center items-center cursor-pointer transition-colors"
                            onClick={toggleMode}
                            aria-label="Toggle dark/light mode"
                        >
                            {theme === 'light' ? (
                                <Icon
                                    icon="solar:moon-linear"
                                    width="20"
                                    className="text-muted-foreground group-hover:text-foreground"
                                />
                            ) : (
                                <Icon
                                    icon="solar:sun-linear"
                                    width="20"
                                    className="text-muted-foreground group-hover:text-foreground"
                                />
                            )}
                        </button>

                        {/* Profile Dropdown */}
                        <Profile />
                    </div>
                </nav>
            </header>

            {/* Mobile Sidebar */}
            <Sheet open={isOpen} onOpenChange={setIsOpen}>
                <SheetContent side="left" className="w-67.5 p-0 border-r-0">
                    <VisuallyHidden>
                        <SheetTitle>Navigasi utama</SheetTitle>
                    </VisuallyHidden>
                    <SidebarLayout onClose={() => setIsOpen(false)} isMobile={true} />
                </SheetContent>
            </Sheet>
        </>
    );
};

export default Header;
