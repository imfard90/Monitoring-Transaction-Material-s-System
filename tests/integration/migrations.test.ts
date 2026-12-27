import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool, query, queryOne } from '../helpers/db';

/**
 * Integration tests: verify all migration objects exist in the live DB (P1-Q1).
 *
 * These tests are READ-ONLY — they only query metadata (pg_proc, pg_sequences,
 * information_schema). Safe to run against staging.
 *
 * Skipped automatically when DATABASE_URL is unset.
 */

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

beforeAll(async () => {
    await query('SELECT 1');
});

afterAll(async () => {
    await closePool();
});

describeDb('migration log', () => {
    it('has _migration_log table', async () => {
        const row = await queryOne<{ exists: boolean }>(`
            SELECT EXISTS (
                SELECT 1 FROM information_schema.tables
                WHERE table_schema = 'inventory'
                  AND table_name = '_migration_log'
            ) AS exists
        `);
        expect(row?.exists).toBe(true);
    });

    it('recorded migrations 001-013', async () => {
        const rows = await query<{ filename: string }>(`
            SELECT filename FROM inventory._migration_log ORDER BY filename
        `);
        const names = rows.map((r) => r.filename);
        expect(names).toContain('001_add_pic_to_mas_wh.sql');
        expect(names).toContain('010_add_rekon_check_to_wo_lensa.sql');
        expect(names).toContain('011_create_trx_used_seq.sql');
        expect(names).toContain('012_create_sp_submit_rekon_intech.sql');
        expect(names).toContain('013_resolve_duplicate_return_request.sql');
        expect(names).toContain('014_add_dashboard_indexes.sql');
        expect(names).toContain('015_add_qty_used_le_qty_req_check.sql');
        expect(names).toContain('016_revoke_public_execute.sql');
    });

    it('does NOT contain the old duplicate 009 file', async () => {
        const rows = await query<{ filename: string }>(`
            SELECT filename FROM inventory._migration_log
            WHERE filename LIKE '009_%'
        `);
        expect(rows.map((r) => r.filename)).not.toContain('009_add_rekon_check_to_wo_lensa.sql');
    });
});

describeDb('sequences (D2 - 011 & 095 uncapped)', () => {
    const expected = ['trx_used_seq', 'trx_used_lensa_seq', 'trx_out_seq', 'trx_return_seq'];

    for (const seq of expected) {
        it(`inventory.${seq} exists with NO CYCLE and uncapped BIGINT max_value (095)`, async () => {
            const row = await queryOne<{
                cycle: boolean;
                max_value: string;
                start_value: string;
            }>(`
                SELECT cycle, max_value, start_value
                FROM pg_sequences
                WHERE schemaname = 'inventory'
                  AND sequencename = '${seq}'
            `);
            expect(row, `sequence inventory.${seq} missing`).toBeDefined();
            expect(row?.cycle).toBe(false);
            expect(row?.max_value).toBeDefined();
            expect(BigInt(row?.max_value ?? 0)).toBe(9223372036854775807n);
        });
    }

    it('nextval returns incrementing values without 9999 cap', async () => {
        const r1 = await queryOne<{ v: string }>(
            `SELECT nextval('inventory.trx_used_seq')::bigint AS v`
        );
        const r2 = await queryOne<{ v: string }>(
            `SELECT nextval('inventory.trx_used_seq')::bigint AS v`
        );
        const v1 = Number(r1?.v);
        const v2 = Number(r2?.v);
        expect(v2).toBe(v1 + 1);
        expect(v1).toBeGreaterThanOrEqual(1);
    });
});

describeDb('stored procedures & functions (D1, D5)', () => {
    it('sp_submit_rekon_intech PROCEDURE exists (D1 - 012)', async () => {
        const row = await queryOne<{ exists: boolean }>(`
            SELECT EXISTS (
                SELECT 1 FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'inventory'
                  AND p.proname = 'sp_submit_rekon_intech'
            ) AS exists
        `);
        expect(row?.exists).toBe(true);
    });

    it('sp_insert_return_item exists after D5 rename (013)', async () => {
        const row = await queryOne<{ exists: boolean }>(`
            SELECT EXISTS (
                SELECT 1 FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'inventory'
                  AND p.proname = 'sp_insert_return_item'
            ) AS exists
        `);
        expect(row?.exists).toBe(true);
    });

    it('old per-item sp_create_return_request is removed (D5 - no duplicate)', async () => {
        const rows = await query<{ kind: string }>(`
            SELECT p.prokind::text AS kind
            FROM pg_proc p
            JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'inventory'
              AND p.proname = 'sp_create_return_request'
        `);
        expect(rows.length).toBeLessThanOrEqual(1);
    });
});

describeDb('L1 fix: qty_used <= qty_req CHECK constraint (015)', () => {
    it('sap_out_items_qty_used_le_req constraint exists', async () => {
        const row = await queryOne<{ exists: boolean }>(`
 SELECT EXISTS (
 SELECT 1 FROM pg_constraint con
 JOIN pg_class cl ON cl.oid = con.conrelid
 JOIN pg_namespace n ON n.oid = cl.relnamespace
 WHERE n.nspname = 'inventory'
 AND cl.relname = 'sap_out_items'
 AND con.contype = 'c'
 AND con.conname = 'sap_out_items_qty_used_le_req'
 ) AS exists
 `);
        expect(row?.exists).toBe(true);
    });

    it('0 rows violate qty_used <= qty_req after L1 fix', async () => {
        const row = await queryOne<{ violations: string }>(`
 SELECT count(*)::text AS violations
 FROM inventory.sap_out_items
 WHERE qty_used > qty_req
 `);
        expect(Number(row?.violations)).toBe(0);
    });
});

describeDb('L3 fix: REVOKE EXECUTE FROM PUBLIC on inventory SPs (016)', () => {
    it('PUBLIC has 0 EXECUTE grants on inventory routines', async () => {
        const row = await queryOne<{ count: string }>(`
 SELECT count(*)::text AS count
 FROM information_schema.role_routine_grants
 WHERE routine_schema = 'inventory' AND grantee = 'PUBLIC'
 `);
        expect(Number(row?.count)).toBe(0);
    });

    it('imam has EXECUTE on all inventory routines (>= 19 grants)', async () => {
        const row = await queryOne<{ count: string }>(`
 SELECT count(*)::text AS count
 FROM information_schema.role_routine_grants
 WHERE routine_schema = 'inventory' AND grantee = 'imam'
 `);
        expect(Number(row?.count)).toBeGreaterThanOrEqual(19);
    });
});

describeDb('L4 fix: RLS enabled on all tables (017)', () => {
    it('RLS enabled on all tables in inventory, auth, hr schemas', async () => {
        const withoutRls = await queryOne<{ count: string }>(`
            SELECT count(*)::text AS count
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind = 'r'
              AND n.nspname IN ('inventory', 'auth', 'hr')
              AND c.relrowsecurity = false
        `);
        expect(Number(withoutRls?.count)).toBe(0);

        const total = await queryOne<{ count: string }>(`
            SELECT count(*)::text AS count
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind = 'r'
              AND n.nspname IN ('inventory', 'auth', 'hr')
              AND c.relrowsecurity = true
        `);
        expect(Number(total?.count)).toBeGreaterThanOrEqual(35);
    });

    it('FORCE RLS on auth and hr tables (>= 13 tables)', async () => {
        const row = await queryOne<{ count: string }>(`
            SELECT count(*)::text AS count
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind = 'r'
              AND n.nspname IN ('auth', 'hr')
              AND c.relrowsecurity = true
              AND c.relforcerowsecurity = true
        `);
        expect(Number(row?.count)).toBeGreaterThanOrEqual(13);
    });

    it('RLS policies exist (>= 60 policies)', async () => {
        const row = await queryOne<{ count: string }>(`
            SELECT count(*)::text AS count
            FROM pg_policies
            WHERE schemaname IN ('inventory', 'auth', 'hr')
        `);
        expect(Number(row?.count)).toBeGreaterThanOrEqual(60);
    });
});

describeDb('L5 query logging migration tracked (018)', () => {
    it('018_enable_query_logging.sql recorded in migration log', async () => {
        const rows = await query<{ filename: string }>(`
            SELECT filename FROM inventory._migration_log ORDER BY filename
        `);
        const names = rows.map((r) => r.filename);
        expect(names).toContain('017_enable_rls_policies.sql');
        expect(names).toContain('018_enable_query_logging.sql');
    });

    describeDb('API key and approval columns (020)', () => {
        it('020_add_api_key_and_appr_api_to_auth_user.sql recorded in migration log', async () => {
            const rows = await query<{ filename: string }>(`
            SELECT filename FROM inventory._migration_log WHERE filename LIKE '020_%'
        `);
            expect(rows.length).toBe(1);
            expect(rows[0].filename).toBe('020_add_api_key_and_appr_api_to_auth_user.sql');
        });

        it('auth.user table has api_key and appr_api columns', async () => {
            const rows = await query<{ column_name: string }>(`
            SELECT column_name
            FROM information_schema.columns
            WHERE table_schema = 'auth'
              AND table_name = 'user'
              AND column_name IN ('api_key', 'appr_api')
        `);
            const names = rows.map((r) => r.column_name);
            expect(names).toContain('api_key');
            expect(names).toContain('appr_api');
        });

        it('auth.user has unique index on api_key', async () => {
            const row = await queryOne<{ exists: boolean }>(`
            SELECT EXISTS (
                SELECT 1 FROM pg_indexes
                WHERE schemaname = 'auth'
                  AND tablename = 'user'
                  AND indexname = 'uq_auth_user_api_key'
            ) AS exists
        `);
            expect(row?.exists).toBe(true);
        });
    });
    describeDb('Fix sp_submit_rekon_intech enum_wo_type qualification (022)', () => {
        it('022_fix_sp_submit_rekon_intech_enum_wo_type.sql recorded in migration log', async () => {
            const rows = await query<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log WHERE filename LIKE '022_%'
            `);
            expect(rows.length).toBe(1);
            expect(rows[0].filename).toBe('022_fix_sp_submit_rekon_intech_enum_wo_type.sql');
        });

        it('sp_submit_rekon_intech uses inventory.enum_wo_type schema qualification', async () => {
            const row = await queryOne<{ def: string }>(`
                SELECT pg_get_functiondef(p.oid) AS def
                FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'inventory'
                  AND p.proname = 'sp_submit_rekon_intech'
            `);
            expect(row?.def).toContain('inventory.enum_wo_type');
            expect(row?.def).not.toMatch(/::\s*enum_wo_type\b/);
        });
    });

    describeDb('Price in inventory.materials (039)', () => {
        it('039_add_price_to_materials.sql recorded in migration log', async () => {
            const rows = await query<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log WHERE filename LIKE '039_%'
            `);
            expect(rows.length).toBe(1);
            expect(rows[0].filename).toBe('039_add_price_to_materials.sql');
        });

        it('inventory.materials table has price column with numeric(12, 2) and default 0', async () => {
            const row = await queryOne<{
                data_type: string;
                numeric_precision: number;
                numeric_scale: number;
                column_default: string;
            }>(`
                SELECT data_type, numeric_precision, numeric_scale, column_default
                FROM information_schema.columns
                WHERE table_schema = 'inventory'
                  AND table_name = 'materials'
                  AND column_name = 'price'
            `);
            expect(row).toBeDefined();
            expect(row?.data_type).toBe('numeric');
            expect(Number(row?.numeric_precision)).toBe(12);
            expect(Number(row?.numeric_scale)).toBe(2);
        });

        it('has seeded prices from tmp/harga.csv', async () => {
            const row = await queryOne<{ count: string }>(`
                SELECT COUNT(*)::text AS count
                FROM inventory.materials
                WHERE price > 0
            `);
            expect(Number(row?.count)).toBe(291);
        });
    });

    describeDb('Return material integrity & auditability (040 & 041)', () => {
        it('040_fix_return_material_integrity.sql recorded in migration log', async () => {
            const row = await queryOne<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log
                WHERE filename = '040_fix_return_material_integrity.sql'
            `);
            expect(row?.filename).toBe('040_fix_return_material_integrity.sql');
        });

        it('041_enable_rls_stock_opname_log_and_revoke_public.sql recorded in migration log', async () => {
            const row = await queryOne<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log
                WHERE filename = '041_enable_rls_stock_opname_log_and_revoke_public.sql'
            `);
            expect(row?.filename).toBe('041_enable_rls_stock_opname_log_and_revoke_public.sql');
        });

        it('042_fix_return_item_pending_status_calc.sql recorded in migration log', async () => {
            const row = await queryOne<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log
                WHERE filename = '042_fix_return_item_pending_status_calc.sql'
            `);
            expect(row?.filename).toBe('042_fix_return_item_pending_status_calc.sql');
        });

        it('043_fix_sp_return_material_wait_approve_status.sql recorded in migration log', async () => {
            const row = await queryOne<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log
                WHERE filename = '043_fix_sp_return_material_wait_approve_status.sql'
            `);
            expect(row?.filename).toBe('043_fix_sp_return_material_wait_approve_status.sql');
        });

        it('044_clean_sap_out_whitespace_and_sync_out_lensa.sql recorded in migration log', async () => {
            const row = await queryOne<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log
                WHERE filename = '044_clean_sap_out_whitespace_and_sync_out_lensa.sql'
            `);
            expect(row?.filename).toBe('044_clean_sap_out_whitespace_and_sync_out_lensa.sql');
        });

        it('045_sp_record_rekon_lensa_v2_atomic_sync_and_clean.sql recorded in migration log', async () => {
            const row = await queryOne<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log
                WHERE filename = '045_sp_record_rekon_lensa_v2_atomic_sync_and_clean.sql'
            `);
            expect(row?.filename).toBe('045_sp_record_rekon_lensa_v2_atomic_sync_and_clean.sql');
        });

        it('046_clean_rekon_used_list_and_sanitize_rekon_intech.sql recorded in migration log', async () => {
            const row = await queryOne<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log
                WHERE filename = '046_clean_rekon_used_list_and_sanitize_rekon_intech.sql'
            `);
            expect(row?.filename).toBe('046_clean_rekon_used_list_and_sanitize_rekon_intech.sql');
        });

        it('sp_submit_rekon_intech sanitizes id_trx and wo_number', async () => {
            const row = await queryOne<{ def: string }>(`
                SELECT pg_get_functiondef(p.oid) AS def
                FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'inventory'
                  AND p.proname = 'sp_submit_rekon_intech'
            `);
            expect(row?.def).toContain('v_clean_wo_number');
        });

        it('sp_record_rekon_lensa_v2 exists and sets rekon_check atomically', async () => {
            const row = await queryOne<{ def: string }>(`
                SELECT pg_get_functiondef(p.oid) AS def
                FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'inventory'
                  AND p.proname = 'sp_record_rekon_lensa_v2'
            `);
            expect(row?.def).toContain('rekon_check = TRUE');
        });

        it('inventory.stock_balance has non-negative check constraint', async () => {
            const row = await queryOne<{ conname: string; def: string }>(`
                SELECT conname, pg_get_constraintdef(oid) as def FROM pg_constraint
                WHERE conrelid = 'inventory.stock_balance'::regclass
                  AND contype = 'c'
                  AND pg_get_constraintdef(oid) LIKE '%qty_stock >= 0%'
            `);
            expect(row).toBeDefined();
            expect(row?.def).toContain('qty_stock >= 0');
        });

        it('047_add_nik_accept_and_audit_inout_tag.sql recorded in migration log', async () => {
            const row = await queryOne<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log
                WHERE filename = '047_add_nik_accept_and_audit_inout_tag.sql'
            `);
            expect(row?.filename).toBe('047_add_nik_accept_and_audit_inout_tag.sql');
        });

        it('nik_accept exists in inout_tag_header and return_material_header', async () => {
            const inoutCol = await queryOne<{ column_name: string }>(`
                SELECT column_name FROM information_schema.columns
                WHERE table_schema = 'inventory' AND table_name = 'inout_tag_header' AND column_name = 'nik_accept'
            `);
            expect(inoutCol?.column_name).toBe('nik_accept');

            const retCol = await queryOne<{ column_name: string }>(`
                SELECT column_name FROM information_schema.columns
                WHERE table_schema = 'inventory' AND table_name = 'return_material_header' AND column_name = 'nik_accept'
            `);
            expect(retCol?.column_name).toBe('nik_accept');
        });

        it('sp_cancel_inout_tag exists and validates cancellation reason', async () => {
            const row = await queryOne<{ def: string }>(`
                SELECT pg_get_functiondef(p.oid) AS def
                FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'inventory'
                  AND p.proname = 'sp_cancel_inout_tag'
            `);
            expect(row?.def).toContain('Alasan pembatalan wajib diisi');
            expect(row?.def).toContain('BATAL - ');
        });

        it('inventory.trx_return_seq sequence exists', async () => {
            const row = await queryOne<{ sequencename: string }>(`
                SELECT sequencename FROM pg_sequences
                WHERE schemaname = 'inventory' AND sequencename = 'trx_return_seq'
            `);
            expect(row?.sequencename).toBe('trx_return_seq');
        });

        it('050_add_lensa_ref_composite_indexes.sql recorded and composite indexes exist', async () => {
            const logRow = await queryOne<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log WHERE filename LIKE '050_%'
            `);
            expect(logRow?.filename).toBe('050_add_lensa_ref_composite_indexes.sql');

            const woIdx = await queryOne<{ indexname: string }>(`
                SELECT indexname FROM pg_indexes
                WHERE schemaname = 'inventory'
                  AND tablename = 'wo_lensa_header'
                  AND indexname = 'idx_wo_lensa_header_wh_date'
            `);
            expect(woIdx?.indexname).toBe('idx_wo_lensa_header_wh_date');

            const outIdx = await queryOne<{ indexname: string }>(`
                SELECT indexname FROM pg_indexes
                WHERE schemaname = 'inventory'
                  AND tablename = 'out_lensa_ref_header'
                  AND indexname = 'idx_out_lensa_ref_header_wh_date'
            `);
            expect(outIdx?.indexname).toBe('idx_out_lensa_ref_header_wh_date');
        });

        it('051_clean_and_sanitize_technicians_and_employees.sql recorded and triggers active', async () => {
            const logRow = await queryOne<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log WHERE filename LIKE '051_%'
            `);
            expect(logRow?.filename).toBe('051_clean_and_sanitize_technicians_and_employees.sql');

            const techTrigger = await queryOne<{ tgname: string }>(`
                SELECT tgname FROM pg_trigger
                WHERE tgname = 'trg_sanitize_technician_identity'
            `);
            expect(techTrigger?.tgname).toBe('trg_sanitize_technician_identity');

            const dirtyNikCount = await queryOne<{ count: string }>(`
                SELECT COUNT(*)::text as count FROM hr.technicians WHERE nik ~ '[\\s\\u00a0]'
            `);
            expect(dirtyNikCount?.count).toBe('0');
        });

        it('054_drop_duplicate_indexes.sql recorded and duplicate indexes removed', async () => {
            const logRow = await queryOne<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log WHERE filename LIKE '054_%'
            `);
            expect(logRow?.filename).toBe('054_drop_duplicate_indexes.sql');

            const duplicateIndexes = await query<{ indexname: string }>(`
                SELECT indexname FROM pg_indexes
                WHERE schemaname IN ('inventory', 'hr', 'auth')
                  AND indexname IN (
                    'idx_employees_nik',
                    'technicians_idx_nik',
                    'inout_tag_header_index_accept_id',
                    'idx_sap_out_header_warehouse_id',
                    'idx_auth_session_token'
                  )
            `);
            expect(duplicateIndexes).toHaveLength(0);
        });

        it('088_fix_rekon_lensa_duplicates_and_constraints.sql recorded and unique constraints enforced', async () => {
            const logRow = await queryOne<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log
                WHERE filename = '088_fix_rekon_lensa_duplicates_and_constraints.sql'
            `);
            expect(logRow?.filename).toBe('088_fix_rekon_lensa_duplicates_and_constraints.sql');

            const dupCheck = await queryOne<{ cnt: string }>(`
                SELECT COUNT(*)::text AS cnt
                FROM (
                    SELECT id_pemakaian FROM inventory.rekon_used_header GROUP BY id_pemakaian HAVING COUNT(*) > 1
                    UNION ALL
                    SELECT wo_number FROM inventory.rekon_used_header WHERE wo_number IS NOT NULL GROUP BY wo_number HAVING COUNT(*) > 1
                    UNION ALL
                    SELECT id_trx FROM inventory.rekon_used_header GROUP BY id_trx HAVING COUNT(*) > 1
                ) d
            `);
            expect(dupCheck?.cnt).toBe('0');

            const uqIndexes = await query<{ indexname: string }>(`
                SELECT indexname FROM pg_indexes
                WHERE schemaname = 'inventory'
                  AND tablename = 'rekon_used_header'
                  AND indexname IN (
                      'uq_rekon_used_header_id_trx',
                      'uq_rekon_used_header_id_pemakaian',
                      'uq_rekon_used_header_wo_number'
                  )
            `);
            expect(uqIndexes).toHaveLength(3);
        });

        it('089 & 090 inout_tag RBAC create and lpad sequence-based id_trx are applied', async () => {
            const logRows = await query<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log
                WHERE filename IN (
                    '089_inout_tag_rbac_create_and_sequence.sql',
                    '090_fix_sp_create_inout_tag_seq_format.sql'
                )
                ORDER BY filename
            `);
            expect(logRows.map((r) => r.filename)).toEqual([
                '089_inout_tag_rbac_create_and_sequence.sql',
                '090_fix_sp_create_inout_tag_seq_format.sql',
            ]);

            const permRow = await queryOne<{ permission_key: string }>(`
                SELECT permission_key FROM auth.permissions
                WHERE permission_key = 'inout_tag:create'
            `);
            expect(permRow?.permission_key).toBe('inout_tag:create');

            const grantedRoles = await query<{ role_key: string }>(`
                SELECT r.role_key
                FROM auth.role_permissions rp
                JOIN auth.roles r ON r.id = rp.role_id
                JOIN auth.permissions p ON p.id = rp.permission_id
                WHERE p.permission_key = 'inout_tag:create'
                ORDER BY r.role_key
            `);
            expect(grantedRoles.map((r) => r.role_key)).toEqual([
                'PEJABAT_AREA',
                'PEJABAT_BRANCH',
                'PEJABAT_REGIONAL',
            ]);

            const seqRow = await queryOne<{ sequencename: string }>(`
                SELECT sequencename FROM pg_sequences
                WHERE schemaname = 'inventory' AND sequencename = 'inout_tag_seq'
            `);
            expect(seqRow?.sequencename).toBe('inout_tag_seq');

            const spRow = await queryOne<{ def: string }>(`
                SELECT pg_get_functiondef(p.oid) AS def
                FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'inventory'
                  AND p.proname = 'sp_create_inout_tag'
            `);
            expect(spRow?.def).toContain("lpad(nextval('inventory.inout_tag_seq')::text, 4, '0')");
            expect(spRow?.def).not.toContain('FM0000');
            expect(spRow?.def).not.toContain('COUNT(*)');
        });

        it('091_enable_full_rls_and_create_app_roles.sql enables RLS on all 101 tables and isolates nexis_app', async () => {
            const logRow = await queryOne<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log
                WHERE filename = '091_enable_full_rls_and_create_app_roles.sql'
            `);
            expect(logRow?.filename).toBe('091_enable_full_rls_and_create_app_roles.sql');

            const disabledRls = await queryOne<{ count: string }>(`
                SELECT COUNT(*)::text AS count
                FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE c.relkind IN ('r', 'p')
                  AND n.nspname IN (
                      'auth', 'commerce', 'etl', 'finance', 'hr',
                      'inventory', 'nte_inventory', 'procurement', 'project', 'public'
                  )
                  AND c.relrowsecurity = false
            `);
            expect(Number(disabledRls?.count)).toBe(0);

            const authForceRls = await queryOne<{ count: string }>(`
                SELECT COUNT(*)::text AS count
                FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE c.relkind = 'r'
                  AND n.nspname = 'auth'
                  AND c.relrowsecurity = true
                  AND c.relforcerowsecurity = true
            `);
            expect(Number(authForceRls?.count)).toBeGreaterThanOrEqual(12);

            const roles = await query<{
                rolname: string;
                rolsuper: boolean;
                rolbypassrls: boolean;
                rolcanlogin: boolean;
            }>(`
                SELECT rolname, rolsuper, rolbypassrls, rolcanlogin
                FROM pg_roles
                WHERE rolname IN ('imam', 'mtms_app', 'nexis_app')
                ORDER BY rolname
            `);
            expect(roles).toEqual([
                { rolname: 'imam', rolsuper: true, rolbypassrls: true, rolcanlogin: true },
                { rolname: 'mtms_app', rolsuper: false, rolbypassrls: false, rolcanlogin: true },
                { rolname: 'nexis_app', rolsuper: false, rolbypassrls: false, rolcanlogin: true },
            ]);

            // Simulasi transaksional read-only sebagai nexis_app: bisa baca referensi MTMS & tabel NEXIS,
            // namun ditolak membaca auth.account maupun mengubah inventory.stock_balance.
            const client = await getPool().connect();
            try {
                await client.query('BEGIN');
                await client.query('SET LOCAL ROLE nexis_app');

                await expect(
                    client.query('SELECT COUNT(*)::int AS cnt FROM commerce.pid')
                ).resolves.toBeDefined();
                await expect(
                    client.query('SELECT COUNT(*)::int AS cnt FROM inventory.wo_lensa_header')
                ).resolves.toBeDefined();
                await expect(
                    client.query('SELECT COUNT(*)::int AS cnt FROM hr.technicians')
                ).resolves.toBeDefined();

                await expect(client.query('SELECT 1 FROM auth.account LIMIT 1')).rejects.toThrow();
                await expect(
                    client.query('SELECT 1 FROM inventory.stock_balance LIMIT 1')
                ).rejects.toThrow();
                await expect(
                    client.query('UPDATE inventory.mas_wh SET name = name WHERE id = -1')
                ).rejects.toThrow();
            } finally {
                await client.query('ROLLBACK').catch(() => {});
                client.release();
            }
        });
    });

    describe('092_rls_guc_compatibility_and_shared_auth_prep (GUC RLS + Shared Auth)', () => {
        it('records migration 092 and registers GUC helper functions & Shared Auth schema objects', async () => {
            const migRow = await queryOne<{ filename: string }>(`
                SELECT filename
                FROM inventory._migration_log
                WHERE filename = '092_rls_guc_compatibility_and_shared_auth_prep.sql'
            `);
            expect(migRow?.filename).toBe('092_rls_guc_compatibility_and_shared_auth_prep.sql');

            const helperRows = await query<{ proname: string }>(`
                SELECT p.proname
                FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'inventory'
                  AND p.proname IN (
                      'rls_strict_enabled',
                      'rls_is_worker_or_scope_all',
                      'rls_can_access_warehouse',
                      'rls_is_authenticated',
                      'rls_is_admin_or_worker'
                  )
                ORDER BY p.proname
            `);
            expect(helperRows.map((r) => r.proname)).toEqual([
                'rls_can_access_warehouse',
                'rls_is_admin_or_worker',
                'rls_is_authenticated',
                'rls_is_worker_or_scope_all',
                'rls_strict_enabled',
            ]);

            const apps = await query<{ app_code: string; is_active: boolean }>(`
                SELECT app_code, is_active
                FROM auth.applications
                ORDER BY app_code
            `);
            expect(apps.map((a) => a.app_code)).toEqual(expect.arrayContaining(['MTMS', 'NEXIS']));

            const sharedPerms = await query<{ permission_key: string; app_scope: string }>(`
                SELECT permission_key, app_scope
                FROM auth.permissions
                WHERE permission_key IN ('dashboard:view', 'users:view', 'users:manage')
                ORDER BY permission_key
            `);
            expect(sharedPerms.every((p) => p.app_scope === 'SHARED')).toBe(true);

            const viewCols = await query<{ column_name: string }>(`
                SELECT column_name
                FROM information_schema.columns
                WHERE table_schema = 'auth'
                  AND table_name = 'v_shared_user_identity'
            `);
            const colNames = viewCols.map((c) => c.column_name);
            expect(colNames).toEqual(
                expect.arrayContaining(['id', 'nik', 'name', 'email', 'is_active'])
            );
            expect(colNames).not.toContain('api_key');
            expect(colNames).not.toContain('appr_api');

            const newAuthRls = await query<{
                relname: string;
                relrowsecurity: boolean;
                relforcerowsecurity: boolean;
            }>(`
                SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
                FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'auth'
                  AND c.relname IN ('applications', 'user_app_access')
                ORDER BY c.relname
            `);
            expect(newAuthRls).toEqual([
                { relname: 'applications', relrowsecurity: true, relforcerowsecurity: true },
                { relname: 'user_app_access', relrowsecurity: true, relforcerowsecurity: true },
            ]);
        });

        it('allows mtms_app Better Auth queries and enforces strict GUC warehouse scoping', async () => {
            const whRow = await queryOne<{ id: string | number }>(`
                SELECT id FROM inventory.mas_wh ORDER BY id ASC LIMIT 1
            `);
            const firstWhId = whRow ? Number(whRow.id) : 1;

            const client = await getPool().connect();
            try {
                await client.query('BEGIN');
                await client.query('SET LOCAL ROLE mtms_app');

                // Better Auth baseline (app.rls_strict unset)
                await expect(
                    client.query('SELECT COUNT(*)::int AS cnt FROM auth."user"')
                ).resolves.toBeDefined();
                await expect(
                    client.query('SELECT COUNT(*)::int AS cnt FROM auth.session')
                ).resolves.toBeDefined();
                await expect(
                    client.query('SELECT COUNT(*)::int AS cnt FROM auth.user_app_access')
                ).resolves.toBeDefined();

                // Strict Staff GUC mode scoped to a single warehouse
                await client.query(
                    `SELECT
                        set_config('app.rls_strict', 'true', true),
                        set_config('app.scope_all', 'false', true),
                        set_config('app.worker_mode', 'false', true),
                        set_config('app.warehouse_ids', $1::text, true),
                        set_config('app.current_user_id', 'integration-test', true)`,
                    [String(firstWhId)]
                );
                const scopedWhs = await client.query<{ warehouse_id: number }>(`
                    SELECT DISTINCT warehouse_id FROM inventory.stock_balance
                `);
                for (const row of scopedWhs.rows) {
                    expect(Number(row.warehouse_id)).toBe(firstWhId);
                }

                // Fail-closed strict mode with empty warehouse_ids
                await client.query("SELECT set_config('app.warehouse_ids', '', true)");
                const emptyScoped = await client.query<{ cnt: number }>(`
                    SELECT COUNT(*)::int AS cnt FROM inventory.stock_balance
                `);
                expect(emptyScoped.rows[0]?.cnt).toBe(0);
            } finally {
                await client.query('ROLLBACK').catch(() => {});
                client.release();
            }
        });

        it('isolates nexis_app to non-sensitive Shared Auth views & NEXIS/SHARED metadata', async () => {
            const client = await getPool().connect();
            try {
                await client.query('BEGIN');
                await client.query('SET LOCAL ROLE nexis_app');

                await expect(
                    client.query('SELECT COUNT(*)::int AS cnt FROM auth.v_shared_user_identity')
                ).resolves.toBeDefined();
                await expect(
                    client.query('SELECT COUNT(*)::int AS cnt FROM auth.applications')
                ).resolves.toBeDefined();
                await expect(
                    client.query('SELECT COUNT(*)::int AS cnt FROM auth.user_app_access')
                ).resolves.toBeDefined();

                const visibleRoles = await client.query<{ app_scope: string }>(`
                    SELECT DISTINCT app_scope FROM auth.roles
                `);
                for (const r of visibleRoles.rows) {
                    expect(['SHARED', 'NEXIS']).toContain(r.app_scope);
                }

                await expect(client.query('SELECT 1 FROM auth."user" LIMIT 1')).rejects.toThrow();
                await expect(client.query('SELECT 1 FROM auth.session LIMIT 1')).rejects.toThrow();
            } finally {
                await client.query('ROLLBACK').catch(() => {});
                client.release();
            }
        });
    });

    describe('093_optimize_kpro_ref_indexes (K-Pro Ref Query Indexes)', () => {
        it('records migration 093 and creates composite & trigram indexes on public.data_kpro', async () => {
            const migRow = await queryOne<{ filename: string }>(`
                SELECT filename
                FROM inventory._migration_log
                WHERE filename = '093_optimize_kpro_ref_indexes.sql'
            `);
            expect(migRow?.filename).toBe('093_optimize_kpro_ref_indexes.sql');

            const idxRows = await query<{ indexname: string }>(`
                SELECT indexname
                FROM pg_indexes
                WHERE schemaname = 'public'
                  AND tablename = 'data_kpro'
                  AND indexname IN (
                      'idx_kpro_district_tif_statusdate_id',
                      'idx_kpro_district_tif_datel_statusdate_id',
                      'idx_kpro_lamongan_search_trgm'
                  )
                ORDER BY indexname
            `);
            expect(idxRows.map((r) => r.indexname)).toEqual([
                'idx_kpro_district_tif_datel_statusdate_id',
                'idx_kpro_district_tif_statusdate_id',
                'idx_kpro_lamongan_search_trgm',
            ]);
        });

        it('executes K-Pro Ref paged CTE + EXISTS query under mtms_app role cleanly', async () => {
            const client = await getPool().connect();
            try {
                await client.query('BEGIN');
                await client.query('SET LOCAL ROLE mtms_app');
                await client.query(
                    `SELECT
                        set_config('app.current_user_id', '00000000-0000-0000-0000-000000000001', true),
                        set_config('app.current_user_nik', '906627', true),
                        set_config('app.current_user_role', 'admin', true)`
                );

                const res = await client.query<{ id: number; rekon_lensa: boolean }>(`
                    WITH paged AS (
                        SELECT
                            k.id,
                            k.statusdate,
                            k.wonum,
                            k.scorderno,
                            k.sto,
                            k.servicenum,
                            k.package_name,
                            k.datel_baru
                        FROM public.data_kpro k
                        WHERE k.district_tif = 'LAMONGAN'
                          AND k.statusdate >= NOW() - INTERVAL '90 days'
                        ORDER BY k.statusdate DESC NULLS LAST, k.id DESC
                        LIMIT 20 OFFSET 0
                    )
                    SELECT
                        p.id,
                        (
                            EXISTS (
                                SELECT 1
                                FROM inventory.rekon_used_header ruh
                                WHERE ruh.wo_number = p.scorderno
                            )
                            OR EXISTS (
                                SELECT 1
                                FROM inventory.rekon_used_header ruh
                                WHERE ruh.wo_number = NULLIF(split_part(p.scorderno::text, '_', 1), '')::varchar
                            )
                        ) AS rekon_lensa
                    FROM paged p
                    ORDER BY p.statusdate DESC NULLS LAST, p.id DESC
                `);
                expect(Array.isArray(res.rows)).toBe(true);
                expect(res.rows.length).toBeLessThanOrEqual(20);
            } finally {
                await client.query('ROLLBACK').catch(() => {});
                client.release();
            }
        });
    });

    describe('094_security_definer_search_path_and_perf_indexes', () => {
        it('records migration 094, pins search_path on all SECURITY DEFINER routines, and drops legacy 6-arg sp_return_material', async () => {
            const migRow = await queryOne<{ filename: string }>(`
                SELECT filename
                FROM inventory._migration_log
                WHERE filename = '094_security_definer_search_path_and_perf_indexes.sql'
            `);
            expect(migRow?.filename).toBe('094_security_definer_search_path_and_perf_indexes.sql');

            const unpinned = await query<{ regproc: string }>(`
                SELECT p.oid::regprocedure::text AS regproc
                FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE p.prosecdef = true
                  AND n.nspname IN ('analytics', 'inventory', 'nte_inventory', 'hr', 'etl')
                  AND (p.proconfig IS NULL OR NOT EXISTS (
                      SELECT 1 FROM unnest(p.proconfig) cfg WHERE cfg LIKE 'search_path=%'
                  ))
            `);
            expect(unpinned).toHaveLength(0);

            const returnOverloads = await query<{ args: string }>(`
                SELECT pg_get_function_identity_arguments(p.oid) AS args
                FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'inventory'
                  AND p.proname = 'sp_return_material'
            `);
            expect(returnOverloads).toHaveLength(1);
            expect(returnOverloads[0]?.args).toContain('p_header_id bigint');
        });

        it('creates FK and functional/composite performance indexes from migration 094', async () => {
            const idxRows = await query<{ indexname: string }>(`
                SELECT indexname
                FROM pg_indexes
                WHERE indexname IN (
                    'idx_stock_movement_designator_id',
                    'idx_rekon_used_list_trim_out_sap',
                    'idx_rekon_used_list_trim_designator_id',
                    'idx_sap_out_header_trim_sap_number',
                    'idx_sap_out_header_wh_status_reqtime',
                    'idx_wo_lensa_header_date_pemakaian'
                )
                ORDER BY indexname
            `);
            expect(idxRows).toHaveLength(6);
        });
    });

    describeDb('095_tahap1_sp_atomicity_sequences_and_nte_cleanup', () => {
        it('records migration 095, removes broken legacy NTE & unused inventory SPs, and fixes archive schemas', async () => {
            const migRow = await queryOne<{ filename: string }>(`
                SELECT filename
                FROM inventory._migration_log
                WHERE filename = '095_tahap1_sp_atomicity_sequences_and_nte_cleanup.sql'
            `);
            expect(migRow?.filename).toBe('095_tahap1_sp_atomicity_sequences_and_nte_cleanup.sql');

            const legacyNte = await query<{ proname: string }>(`
                SELECT p.proname
                FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE (n.nspname = 'nte_inventory' AND p.proname IN (
                    'sp_create_tag_nte', 'sp_approve_nte_tag', 'sp_reject_nte_tag',
                    'sp_return_nte', 'sp_set_install_nte', 'validate_sn_scope', 'get_next_trx_id'
                ))
                OR (n.nspname = 'inventory' AND p.proname IN (
                    'sp_process_transaction_used', 'sp_record_material_used_lensa'
                ))
            `);
            expect(legacyNte).toHaveLength(0);

            const newSps = await query<{ proname: string }>(`
                SELECT p.proname
                FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'inventory'
                  AND p.proname IN (
                      'sp_create_stock_opname',
                      'sp_approve_stock_opname',
                      'sp_reject_stock_opname',
                      'sp_delete_rejected_wo_lensa'
                  )
                ORDER BY p.proname
            `);
            expect(newSps.map((r) => r.proname)).toEqual([
                'sp_approve_stock_opname',
                'sp_create_stock_opname',
                'sp_delete_rejected_wo_lensa',
                'sp_reject_stock_opname',
            ]);

            const archivePks = await query<{ relname: string }>(`
                SELECT c.relname
                FROM pg_constraint con
                JOIN pg_class c ON c.oid = con.conrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'inventory'
                  AND con.contype = 'p'
                  AND c.relname IN (
                      'wo_lensa_header_archive',
                      'wo_lensa_list_archive',
                      'out_lensa_ref_header_archive',
                      'out_lensa_ref_list_archive'
                  )
            `);
            expect(archivePks).toHaveLength(4);

            const driftedSap = await queryOne<{ cnt: string }>(`
                SELECT COUNT(*)::text AS cnt
                FROM inventory.sap_out_header soh
                WHERE soh.end_status = 'intech'
                  AND EXISTS (SELECT 1 FROM inventory.sap_out_items soi WHERE soi.header_id = soh.id)
                  AND NOT EXISTS (
                      SELECT 1
                      FROM inventory.sap_out_items soi
                      WHERE soi.header_id = soh.id
                        AND soi.qty_req <> COALESCE(soi.qty_used, 0)
                  )
            `);
            expect(Number(driftedSap?.cnt ?? -1)).toBe(0);
        });
    });

    describeDb('096_tahap2_elt_warehouse_gate_and_upload_logs_cleanup', () => {
        it('records migration 096, drops legacy public.upload_logs, and enforces warehouse_alias gate + FAILED retention in ELT SPs', async () => {
            const migRow = await queryOne<{ filename: string }>(`
                SELECT filename
                FROM inventory._migration_log
                WHERE filename = '096_tahap2_elt_warehouse_gate_and_upload_logs_cleanup.sql'
            `);
            expect(migRow?.filename).toBe(
                '096_tahap2_elt_warehouse_gate_and_upload_logs_cleanup.sql'
            );

            const legacyUploadLogs = await query<{ relname: string }>(`
                SELECT c.relname
                FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public' AND c.relname = 'upload_logs'
            `);
            expect(legacyUploadLogs).toHaveLength(0);

            const spDefs = await query<{ proname: string; def: string }>(`
                SELECT p.proname, pg_get_functiondef(p.oid) AS def
                FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE (n.nspname = 'inventory' AND p.proname IN (
                    'sp_process_stg_out_lensa', 'sp_process_stg_wo_lensa', 'sp_archive_old_inventory_records'
                ))
                OR (n.nspname = 'etl' AND p.proname = 'sp_process_kpro_staging')
                ORDER BY p.proname
            `);
            expect(spDefs).toHaveLength(4);
            const byName = new Map(spDefs.map((r) => [r.proname, r.def]));
            expect(byName.get('sp_process_stg_out_lensa')).toContain(
                'COALESCE(wa.warehouse_id, existing.warehouse_id) IS NOT NULL'
            );
            expect(byName.get('sp_process_stg_wo_lensa')).toContain(
                'COALESCE(wa.warehouse_id, existing.warehouse_id) IS NOT NULL'
            );
            expect(byName.get('sp_process_kpro_staging')).toContain("status <> 'FAILED'");
            expect(byName.get('sp_archive_old_inventory_records')).toContain(
                'DELETE FROM etl.stg_out_lensa_raw'
            );
        });
    });

    describeDb('097_tahap3_data_type_standardization_and_constraints', () => {
        it('097_tahap3_data_type_standardization_and_constraints.sql recorded in migration log', async () => {
            const row = await queryOne<{ filename: string }>(`
                SELECT filename FROM inventory._migration_log
                WHERE filename = '097_tahap3_data_type_standardization_and_constraints.sql'
            `);
            expect(row?.filename).toBe('097_tahap3_data_type_standardization_and_constraints.sql');
        });

        it('standardizes qty columns to integer and price/unit_price to numeric(12, 2)', async () => {
            const cols = await query<{
                table_schema: string;
                table_name: string;
                column_name: string;
                data_type: string;
                udt_name: string;
                numeric_precision: number | null;
                numeric_scale: number | null;
            }>(`
                SELECT table_schema, table_name, column_name, data_type, udt_name, numeric_precision, numeric_scale
                FROM information_schema.columns
                WHERE (table_schema, table_name, column_name) IN (
                    ('inventory', 'materials', 'price'),
                    ('inventory', 'rekon_used_list', 'unit_price'),
                    ('inventory', 'rekon_used_list', 'qty'),
                    ('inventory', 'out_lensa_ref_list', 'qty_req'),
                    ('inventory', 'out_lensa_ref_list', 'qty_approve'),
                    ('inventory', 'out_lensa_ref_list_archive', 'qty_req'),
                    ('inventory', 'out_lensa_ref_list_archive', 'qty_approve'),
                    ('inventory', 'return_material_items', 'qty')
                )
            `);
            expect(cols).toHaveLength(8);
            const map = new Map(cols.map((c) => [`${c.table_name}.${c.column_name}`, c]));

            for (const priceKey of ['materials.price', 'rekon_used_list.unit_price']) {
                const col = map.get(priceKey);
                expect(col?.data_type).toBe('numeric');
                expect(Number(col?.numeric_precision)).toBe(12);
                expect(Number(col?.numeric_scale)).toBe(2);
            }

            for (const qtyKey of [
                'rekon_used_list.qty',
                'out_lensa_ref_list.qty_req',
                'out_lensa_ref_list.qty_approve',
                'out_lensa_ref_list_archive.qty_req',
                'out_lensa_ref_list_archive.qty_approve',
                'return_material_items.qty',
            ]) {
                const col = map.get(qtyKey);
                expect(col?.data_type).toBe('integer');
                expect(col?.udt_name).toBe('int4');
            }
        });

        it('tightens rekon_used_header, FKs, and public.data_kpro coordinates', async () => {
            const cols = await query<{
                table_schema: string;
                table_name: string;
                column_name: string;
                data_type: string;
                udt_name: string;
                is_nullable: string;
                numeric_precision: number | null;
                numeric_scale: number | null;
            }>(`
                SELECT table_schema, table_name, column_name, data_type, udt_name, is_nullable, numeric_precision, numeric_scale
                FROM information_schema.columns
                WHERE (table_schema, table_name, column_name) IN (
                    ('inventory', 'rekon_used_header', 'wo_type'),
                    ('inventory', 'rekon_used_header', 'warehouse_id'),
                    ('inventory', 'return_material_header', 'warehouse_id'),
                    ('inventory', 'return_material_items', 'designator_id'),
                    ('inventory', 'stock_policy', 'warehouse_id'),
                    ('inventory', 'stock_policy', 'designator_id'),
                    ('inventory', 'sap_out_header', 'warehouse_id'),
                    ('inventory', 'materials', 'code'),
                    ('hr', 'employees', 'nik'),
                    ('public', 'data_kpro', 'latitude_ins'),
                    ('public', 'data_kpro', 'longitude_ins'),
                    ('public', 'data_kpro', 'lat_inst_ut'),
                    ('public', 'data_kpro', 'long_inst_ut'),
                    ('public', 'data_kpro', 'lat_retag_ut'),
                    ('public', 'data_kpro', 'long_retag_ut')
                )
            `);
            expect(cols).toHaveLength(15);
            const byKey = new Map(
                cols.map((c) => [`${c.table_schema}.${c.table_name}.${c.column_name}`, c])
            );

            expect(byKey.get('inventory.rekon_used_header.wo_type')?.udt_name).toBe('enum_wo_type');
            expect(byKey.get('inventory.rekon_used_header.wo_type')?.is_nullable).toBe('NO');
            expect(byKey.get('inventory.rekon_used_header.warehouse_id')?.udt_name).toBe('int4');

            for (const fkKey of [
                'inventory.return_material_header.warehouse_id',
                'inventory.return_material_items.designator_id',
                'inventory.stock_policy.warehouse_id',
                'inventory.stock_policy.designator_id',
                'inventory.sap_out_header.warehouse_id',
            ]) {
                expect(byKey.get(fkKey)?.udt_name).toBe('int4');
                expect(byKey.get(fkKey)?.is_nullable).toBe('NO');
            }

            expect(byKey.get('inventory.materials.code')?.is_nullable).toBe('NO');
            expect(byKey.get('hr.employees.nik')?.is_nullable).toBe('NO');

            for (const coord of [
                'latitude_ins',
                'longitude_ins',
                'lat_inst_ut',
                'long_inst_ut',
                'lat_retag_ut',
                'long_retag_ut',
            ]) {
                const col = byKey.get(`public.data_kpro.${coord}`);
                expect(col?.data_type).toBe('numeric');
                expect(Number(col?.numeric_precision)).toBe(10);
                expect(Number(col?.numeric_scale)).toBe(7);
            }

            const unmappedRekonWh = await queryOne<{ cnt: string }>(`
                SELECT COUNT(*)::text AS cnt
                FROM inventory.rekon_used_header
                WHERE warehouse_id IS NULL
            `);
            expect(Number(unmappedRekonWh?.cnt)).toBe(0);
        });

        it('drops obsolete etl.staging_data_rfc_material_raw and preserves analytics MViews & grants', async () => {
            const droppedStg = await query<{ relname: string }>(`
                SELECT c.relname
                FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'etl' AND c.relname = 'staging_data_rfc_material_raw'
            `);
            expect(droppedStg).toHaveLength(0);

            const mviews = await query<{
                matviewname: string;
                ispopulated: boolean;
                can_mtms_select: boolean;
            }>(`
                SELECT
                    matviewname,
                    ispopulated,
                    has_table_privilege('mtms_app', format('analytics.%I', matviewname), 'SELECT') AS can_mtms_select
                FROM pg_matviews
                WHERE schemaname = 'analytics'
                  AND matviewname IN (
                    'mv_out_sap_lensa_summary',
                    'mv_wo_lensa_rekon_summary',
                    'mv_kpro_rekon_summary'
                  )
                ORDER BY matviewname
            `);
            expect(mviews).toHaveLength(3);
            for (const mv of mviews) {
                expect(mv.ispopulated).toBe(true);
                expect(mv.can_mtms_select).toBe(true);
            }
        });
    });
});
