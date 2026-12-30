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
            <header className="sticky top-0 z-10 w-full shrink-0 bg-background/80 backdrop-blur-md border-b border-border transition-colors duration-200">
                <nav
                    aria-label="Navigasi utama"
                    className="flex justify-between items-center py-3 px-4 sm:px-6 lg:px-8 max-w-full"
                >
                    {/* LEFT SECTION */}
                    <div className="flex items-center gap-2">
                        {/* Hamburger for mobile */}
                        <button
                            type="button"
                            onClick={() => setIsOpen(true)}
                            className="xl:hidden px-3 hover:text-primary text-foreground relative after:absolute after:w-10 after:h-10 after:rounded-full hover:after:bg-lightprimary after:bg-transparent rounded-full flex justify-center items-center cursor-pointer"
                            aria-label="Buka menu navigasi"
                        >
                            <Icon icon="solar:hamburger-menu-linear" height={24} width={24} />
                        </button>
                        {/* Logo for mobile */}
                        <div className="xl:hidden block ml-2">
                            <FullLogo />
                        </div>
                        {/* Search (Desktop & Tablet) */}
                        <div className="hidden md:block relative ml-2 xl:ml-0">
                            <Search />
                        </div>
                    </div>

                    {/* RIGHT SECTION */}
                    <div className="flex items-center gap-2 sm:gap-3">
                        {/* Notification Bell */}
                        <NotificationBell />

                        {/* Theme Toggle */}
                        <button
                            type="button"
                            className="h-9 w-9 hover:text-primary hover:bg-lightprimary group focus:ring-0 rounded-full flex justify-center items-center cursor-pointer transition-colors"
                            onClick={toggleMode}
                            aria-label="Toggle dark/light mode"
                        >
                            {theme === 'light' ? (
                                <Icon
                                    icon="solar:moon-linear"
                                    width="22"
                                    className="text-foreground dark:text-muted-foreground group-hover:text-primary dark:group-hover:text-blue-400"
                                />
                            ) : (
                                <Icon
                                    icon="solar:sun-linear"
                                    width="22"
                                    className="text-foreground dark:text-muted-foreground group-hover:text-primary dark:group-hover:text-blue-400"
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
