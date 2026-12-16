module.exports = {
    apps: [
        {
            name: 'mtms-web',
            script: 'node_modules/next/dist/bin/next',
            args: 'start -H 127.0.0.1',
            instances: 4, // Bisa diubah ke 'max' untuk memanfaatkan multi-core CPU di server
            exec_mode: 'cluster',
            autorestart: true,
            watch: false,
            max_memory_restart: '2G',
            env: {
                NODE_ENV: 'development',
                PORT: 8000,
            },
            env_production: {
                NODE_ENV: 'production',
                PORT: 8000,
                RUN_EMBEDDED_CRON: 'false', // Nonaktifkan embedded cron di web server Next.js
            },
        },
        {
            name: 'mtms-worker',
            script: 'src/workers/scraper-worker.ts',
            node_args: '--import tsx',
            instances: 1, // Dedicated worker wajib 1 instance (fork)
            exec_mode: 'fork',
            autorestart: true,
            watch: false,
            max_memory_restart: '4G', // Headroom RAM untuk Chromium Playwright
            kill_timeout: 30000, // Waktu toleransi 30s untuk graceful shutdown
            env: {
                NODE_ENV: 'development',
                WORKER_ROLE: 'scraper-cron',
            },
            env_production: {
                NODE_ENV: 'production',
                WORKER_ROLE: 'scraper-cron',
            },
        },
        {
            name: 'mtms-kpro',
            script: 'src/workers/kpro-worker.ts',
            node_args: '--import tsx',
            instances: 1, // Dedicated worker wajib 1 instance (fork)
            exec_mode: 'fork',
            autorestart: true,
            watch: false,
            max_memory_restart: '2G', // Headroom RAM untuk Playwright login & parsing
            kill_timeout: 30000,
            env: {
                NODE_ENV: 'development',
                WORKER_ROLE: 'kpro-sync',
            },
            env_production: {
                NODE_ENV: 'production',
                WORKER_ROLE: 'kpro-sync',
            },
        },
    ],
};
