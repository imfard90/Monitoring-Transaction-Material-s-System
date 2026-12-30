export const PublicFooter = () => {
    const year = new Intl.DateTimeFormat('en-US', {
        year: 'numeric',
        timeZone: 'Asia/Jakarta',
    }).format(new Date());

    return (
        <footer className="mt-auto w-full px-4 sm:px-6 py-4">
            <p className="text-sm text-center text-muted-foreground font-medium">
                © {year} MTMS develop by CreDEa brand by Dima Rafsa Berkarya - All rights reserved.
            </p>
        </footer>
    );
};
