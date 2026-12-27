import { describe, expect, it } from 'vitest';
import { formatSafeConnectionTarget, resolveMigrationConnectionConfig } from '../../run-migration';

describe('run-migration connection resolution', () => {
    it('prefers MIGRATION_DATABASE_URL over runtime DATABASE_URL', () => {
        const result = resolveMigrationConnectionConfig({
            DATABASE_URL: 'postgresql://mtms_app:app-secret@localhost:5432/gresik',
            MIGRATION_DATABASE_URL: 'postgresql://imam:admin-secret@localhost:5432/gresik',
        });

        expect(result).toEqual({
            connectionString: 'postgresql://imam:admin-secret@localhost:5432/gresik',
            source: 'MIGRATION_DATABASE_URL',
        });
    });

    it('falls back to DATABASE_URL when MIGRATION_DATABASE_URL is unset or blank', () => {
        const result = resolveMigrationConnectionConfig({
            DATABASE_URL: '  postgresql://imam:admin-secret@100.90.80.70:5432/gresik  ',
            MIGRATION_DATABASE_URL: '   ',
        });

        expect(result).toEqual({
            connectionString: 'postgresql://imam:admin-secret@100.90.80.70:5432/gresik',
            source: 'DATABASE_URL',
        });
    });

    it('throws an explicit error when neither MIGRATION_DATABASE_URL nor DATABASE_URL is set', () => {
        expect(() => resolveMigrationConnectionConfig({})).toThrow(
            /MIGRATION_DATABASE_URL.*DATABASE_URL/
        );
    });

    it('redacts passwords when formatting the connection target for logs', () => {
        const safe = formatSafeConnectionTarget(
            'postgresql://imam:super-secret-password@100.90.80.70:5432/gresik'
        );

        expect(safe).toBe('imam@100.90.80.70:5432/gresik');
        expect(safe).not.toContain('super-secret-password');
    });
});
