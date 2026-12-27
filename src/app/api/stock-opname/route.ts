import { sql } from 'kysely';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { parseStockOpnamePdf } from '@/app/(DashboardLayout)/form/stock-opname/_utils/pdf-parser';
import { getSessionUser } from '@/lib/auth-server';
import { db } from '@/lib/db/db';
import { AuthenticationError, AuthorizationError } from '@/lib/errors';
import { actionLogger, securityLogger } from '@/lib/logger';
import { canAccessWarehouse } from '@/lib/policies';
import { rateLimit } from '@/lib/security/rate-limit';
import { validateSapStockOpnamePdf } from '@/lib/security/pdf-authenticity';

export const dynamic = 'force-dynamic';

const MATCH_LIMIT = 20;
const MATCH_WINDOW_SEC = 60;
const MAX_MATERIALS = 2000;
const MAX_PDF_BYTES = 10 * 1024 * 1024; // 10MB

const MatchSchema = z.object({
    materials: z
        .array(
            z.object({
                warehouse_id: z.coerce.number().int().positive(),
                material_code: z.string().trim().min(1).max(64),
                saldo_sap: z.coerce.number().int(),
            })
        )
        .min(1)
        .max(MAX_MATERIALS),
});

export async function POST(req: NextRequest) {
    try {
        const user = await getSessionUser().catch(() => null);
        if (!user?.nik) throw new AuthenticationError();

        const rate = await rateLimit(`stock-opname:${user.nik}`, MATCH_LIMIT, MATCH_WINDOW_SEC, {
            failClosed: true,
        });
        if (!rate.success) {
            return NextResponse.json({ error: 'Terlalu banyak permintaan.' }, { status: 429 });
        }

        const contentType = req.headers.get('content-type') ?? '';
        let rawMaterials: Array<{
            warehouse_id: number;
            material_code: string;
            saldo_sap: number;
        }> = [];
        let pdfMeta: {
            warehouse_id: number;
            warehouse: string;
            totalRows: number;
            authenticity: {
                status: string;
                sha256: string;
                producer: string | null;
                creator: string | null;
                eofCount: number;
            };
        } | null = null;

        if (contentType.includes('multipart/form-data')) {
            const formData = await req.formData().catch(() => null);
            const file = formData?.get('file');
            if (!(file instanceof File)) {
                return NextResponse.json({ error: 'Berkas PDF wajib diunggah.' }, { status: 400 });
            }
            if (file.size === 0 || file.size > MAX_PDF_BYTES) {
                return NextResponse.json(
                    { error: 'Ukuran berkas PDF harus antara 1 byte hingga 10 MB.' },
                    { status: 400 }
                );
            }

            const bytes = new Uint8Array(await file.arrayBuffer());
            const authenticity = validateSapStockOpnamePdf(bytes);
            if (!authenticity.isValid) {
                securityLogger.warn('Stock opname PDF authenticity rejected', {
                    nik: user.nik,
                    fileName: file.name,
                    status: authenticity.status,
                    reasons: authenticity.reasons,
                    sha256: authenticity.sha256,
                    producer: authenticity.producer,
                    creator: authenticity.creator,
                    eofCount: authenticity.eofCount,
                });
                return NextResponse.json(
                    {
                        error:
                            authenticity.reasons[0] ?? 'Dokumen PDF gagal verifikasi keaslian SAP.',
                        authenticity: {
                            status: authenticity.status,
                            sha256: authenticity.sha256,
                            reasons: authenticity.reasons,
                        },
                    },
                    { status: 422 }
                );
            }

            const masterWarehouses = await db
                .selectFrom('inventory.mas_wh')
                .select(['id', 'name'])
                .orderBy('name', 'asc')
                .execute()
                .catch(() => []);

            const parsedPdf = await parseStockOpnamePdf(authenticity.authoritativeBytes, {
                masterWarehouses,
            });

            if (parsedPdf.materials.length === 0) {
                return NextResponse.json(
                    { error: 'Tidak ada baris material yang berhasil diekstrak dari PDF.' },
                    { status: 422 }
                );
            }

            if (!canAccessWarehouse(user, parsedPdf.warehouse_id)) {
                return NextResponse.json(
                    {
                        error: `Akses ditolak. Anda tidak memiliki otorisasi untuk gudang "${parsedPdf.warehouse}".`,
                    },
                    { status: 403 }
                );
            }

            rawMaterials = parsedPdf.materials.map((m) => ({
                warehouse_id: m.warehouse_id,
                material_code: m.material_code,
                saldo_sap: m.saldo_sap,
            }));

            pdfMeta = {
                warehouse_id: parsedPdf.warehouse_id,
                warehouse: parsedPdf.warehouse,
                totalRows: parsedPdf.totalRows,
                authenticity: {
                    status: authenticity.status,
                    sha256: authenticity.sha256,
                    producer: authenticity.producer,
                    creator: authenticity.creator,
                    eofCount: authenticity.eofCount,
                },
            };
        } else {
            const parsed = MatchSchema.safeParse(await req.json().catch(() => null));
            if (!parsed.success) {
                return NextResponse.json({ error: 'Data materials wajib diisi.' }, { status: 400 });
            }
            rawMaterials = parsed.data.materials;
        }

        // Filter materials according to staff warehouse authorization
        const authorizedMaterials: Array<{
            warehouse_id: number;
            material_code: string;
            saldo_sap: number;
        }> = [];

        for (const item of rawMaterials) {
            if (canAccessWarehouse(user, item.warehouse_id)) {
                authorizedMaterials.push(item);
            }
        }

        if (authorizedMaterials.length === 0) {
            return NextResponse.json({ error: 'Akses gudang ditolak.' }, { status: 403 });
        }

        const warehouseIds = [...new Set(authorizedMaterials.map((item) => item.warehouse_id))];

        // Query MTMS current stock balance for the authorized warehouses
        const mtmsStock = await db
            .selectFrom('inventory.stock_balance')
            .innerJoin('inventory.mas_wh as wh', (join) =>
                join.onRef('inventory.stock_balance.warehouse_id', '=', 'wh.id')
            )
            .innerJoin('inventory.materials as mat', (join) =>
                join.onRef('inventory.stock_balance.designator_id', '=', 'mat.id')
            )
            .where(
                sql<boolean>`${sql.ref('inventory.stock_balance.warehouse_id')} = ANY(${warehouseIds}::int[])`
            )
            .select([
                'inventory.stock_balance.warehouse_id',
                'wh.name as warehouse_name',
                'mat.id as material_id',
                'mat.code as material_code',
                'mat.description as material_name',
                'inventory.stock_balance.qty_stock',
            ])
            .execute();

        const mtmsStockMap = new Map<string, { qty: number; name: string }>();
        for (const row of mtmsStock) {
            const key = `${row.warehouse_id}|${String(row.material_code).trim().toUpperCase()}`;
            mtmsStockMap.set(key, {
                qty: row.qty_stock ?? 0,
                name: row.material_name ?? '',
            });
        }

        // Map every authorized item from SAP against MTMS (robust outer match)
        const results = authorizedMaterials.map((item) => {
            const code = item.material_code.trim().toUpperCase();
            const key = `${item.warehouse_id}|${code}`;
            const existing = mtmsStockMap.get(key);
            const mtmsQty = existing ? existing.qty : 0;
            const matName = existing?.name ?? '';

            return {
                material_code: code,
                material_name: matName,
                qty_system: mtmsQty,
                qty_opname: item.saldo_sap,
                difference: item.saldo_sap - mtmsQty,
            };
        });

        actionLogger.info('Stock opname matched', {
            nik: user.nik,
            rows: rawMaterials.length,
            matches: results.length,
            ...(pdfMeta
                ? {
                      pdfStatus: pdfMeta.authenticity.status,
                      pdfSha256: pdfMeta.authenticity.sha256,
                  }
                : {}),
        });

        return NextResponse.json({
            success: true,
            ...(pdfMeta ?? {}),
            data: results,
        });
    } catch (error: unknown) {
        if (error instanceof AuthenticationError) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        }
        if (error instanceof AuthorizationError) {
            return NextResponse.json({ error: 'Akses gudang ditolak.' }, { status: 403 });
        }
        actionLogger.error(
            'stock-opname API error',
            error instanceof Error ? error : new Error(String(error))
        );
        return NextResponse.json({ error: 'Gagal membandingkan stok.' }, { status: 500 });
    }
}
