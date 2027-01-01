export const Footer = () => {
    const currentYear = new Intl.DateTimeFormat('en-US', {
        year: 'numeric',
        timeZone: 'Asia/Jakarta',
    }).format(new Date());

    return (
        <footer className="mt-auto py-3 text-center text-xs text-muted-foreground font-medium">
            {`© ${currentYear} Monitoring Transaction Material's System (MTMS). All rights reserved.`}
        </footer>
    );
};
