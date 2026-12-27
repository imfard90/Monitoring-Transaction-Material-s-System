import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import 'dotenv/config';

/**
 * Migration runner — menjalankan semua file .sql di src/lib/db/migrations/ secara berurutan.
 *
 * Perubahan (P0-D4 + Role Isolation 091/092):
 * - Tidak lagi hardcode single file; baca semua *.sql urut leksikografis.
 * - Memprioritaskan `MIGRATION_DATABASE_URL` (role pemilik skema/superuser seperti `imam`)
 *   dibandingkan `DATABASE_URL` runtime aplikasi (`mtms_app` yang bersifat non-superuser RLS).
 * - process.exit(1) on failure agar CI gagal.
 * - Tracking migrasi via tabel inventory._migration_log.
 */

const MIGRATIONS_DIR = path.join(process.cwd(), 'src/lib/db/migrations');
const MIGRATION_LOG_TABLE = 'inventory._migration_log';

export type MigrationConnectionSource = 'MIGRATION_DATABASE_URL' | 'DATABASE_URL';

export interface MigrationConnectionConfig {
    connectionString: string;
    source: MigrationConnectionSource;
}

/**
 * Resolves the PostgreSQL connection URI for migrations, preferring `MIGRATION_DATABASE_URL`
 * over runtime `DATABASE_URL` so restricted runtime roles (`mtms_app`) do not block DDL.
 */
export function resolveMigrationConnectionConfig(
    env: Record<string, string | undefined> = process.env
): MigrationConnectionConfig {
    const migrationUrl = env.MIGRATION_DATABASE_URL?.trim();
    if (migrationUrl) {
        return {
            connectionString: migrationUrl,
            source: 'MIGRATION_DATABASE_URL',
        };
    }

    const databaseUrl = env.DATABASE_URL?.trim();
    if (databaseUrl) {
        return {
            connectionString: databaseUrl,
            source: 'DATABASE_URL',
        };
    }

    throw new Error(
        'Database connection string is missing. Set MIGRATION_DATABASE_URL (recommended) or DATABASE_URL in .env.'
    );
}

/**
 * Formats a PostgreSQL URI for safe logging without exposing credentials.
 */
export function formatSafeConnectionTarget(connectionString: string): string {
    try {
        const parsed = new URL(connectionString);
        const user = parsed.username || 'unknown';
        const port = parsed.port ? `:${parsed.port}` : '';
        return `${user}@${parsed.hostname}${port}${parsed.pathname}`;
    } catch {
        return '<custom-connection-string>';
    }
}

function enrichPermissionError(error: unknown, source: MigrationConnectionSource): Error {
    const pgCode =
        typeof error === 'object' && error !== null && 'code' in error
            ? String((error as { code?: unknown }).code)
            : '';
    const message = error instanceof Error ? error.message : String(error);

    if (pgCode === '42501' || /permission denied/i.test(message)) {
        const guidance =
            source === 'DATABASE_URL'
                ? 'Set MIGRATION_DATABASE_URL in .env to a schema-owner / superuser PostgreSQL URI (e.g. role "imam") instead of the restricted runtime role in DATABASE_URL.'
                : 'Ensure the PostgreSQL role in MIGRATION_DATABASE_URL owns the target schemas or has superuser/DDL privileges.';
        return new Error(`${message}\n   Hint: ${guidance}`);
    }

    return error instanceof Error ? error : new Error(message);
}

async function ensureMigrationLogTable(pool: Pool): Promise<void> {
    const existingCheck = await pool.query<{ exists: boolean }>(
        'SELECT to_regclass($1) IS NOT NULL AS exists',
        [MIGRATION_LOG_TABLE]
    );
    if (existingCheck.rows[0]?.exists) {
        return;
    }

    await pool.query(`
        CREATE SCHEMA IF NOT EXISTS inventory;
        CREATE TABLE IF NOT EXISTS ${MIGRATION_LOG_TABLE} (
            id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            filename VARCHAR NOT NULL UNIQUE,
            executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
}

async function getExecutedMigrations(pool: Pool): Promise<Set<string>> {
    const result = await pool.query<{ filename: string }>(
        `SELECT filename FROM ${MIGRATION_LOG_TABLE} ORDER BY filename`
    );
    return new Set(result.rows.map((r) => r.filename));
}

export async function runMigrations(): Promise<void> {
    const { connectionString, source } = resolveMigrationConnectionConfig();
    const pool = new Pool({
        connectionString,
    });

    try {
        console.log('📊 Migration runner starting...');
        console.log(`   Directory: ${MIGRATIONS_DIR}`);
        console.log(`   Connection: ${source} (${formatSafeConnectionTarget(connectionString)})`);

        if (!fs.existsSync(MIGRATIONS_DIR)) {
            throw new Error(`Migrations directory not found: ${MIGRATIONS_DIR}`);
        }

        // Ensure tracking table exists (skips DDL if table is already present)
        try {
            await ensureMigrationLogTable(pool);
        } catch (error) {
            throw enrichPermissionError(error, source);
        }

        // List all .sql files sorted lexicographically (ensures 001 → 002 → ... → 010)
        const files = fs
            .readdirSync(MIGRATIONS_DIR)
            .filter((f) => f.endsWith('.sql'))
            .sort();

        if (files.length === 0) {
            console.log('   No migration files found.');
            return;
        }

        // Detect duplicate prefixes (e.g., two files starting with 009_)
        const prefixes = files.map((f) => f.split('_')[0]);
        const duplicates = prefixes.filter((p, i) => prefixes.indexOf(p) !== i);
        if (duplicates.length > 0) {
            console.warn(
                `⚠️  WARNING: Duplicate migration prefix detected: ${duplicates.join(', ')}`
            );
            console.warn(
                '   Files will run in lexicographic order. Consider renaming to avoid ambiguity.'
            );
        }

        const executed = await getExecutedMigrations(pool);
        let runCount = 0;

        for (const file of files) {
            if (executed.has(file)) {
                console.log(`   ✓ SKIP (already executed): ${file}`);
                continue;
            }

            const filePath = path.join(MIGRATIONS_DIR, file);
            const sql = fs.readFileSync(filePath, 'utf8');

            console.log(`   → RUNNING: ${file}`);

            await pool.query('BEGIN');
            try {
                await pool.query(sql);
                await pool.query(`INSERT INTO ${MIGRATION_LOG_TABLE} (filename) VALUES ($1)`, [
                    file,
                ]);
                await pool.query('COMMIT');
                console.log(`   ✓ DONE: ${file}`);
                runCount++;
            } catch (error) {
                await pool.query('ROLLBACK');
                const detailed = enrichPermissionError(error, source);
                throw new Error(`Migration failed: ${file}\n${detailed.message}`);
            }
        }

        console.log(
            `✅ Migration complete. ${runCount} file(s) executed, ${executed.size} skipped.`
        );
    } catch (error) {
        console.error('❌ Migration failed:', error);
        process.exit(1);
    } finally {
        await pool.end();
    }
}

function isCliEntrypoint(): boolean {
    const entryArg = process.argv[1];
    if (!entryArg) return false;
    try {
        const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
        const argPath = fs.realpathSync(path.resolve(entryArg));
        return selfPath === argPath;
    } catch {
        return false;
    }
}

if (isCliEntrypoint()) {
    void runMigrations();
}
