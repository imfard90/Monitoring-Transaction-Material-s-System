import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateSapStockOpnamePdf } from '@/lib/security/pdf-authenticity';

function makeMinimalPdf(opts: {
    producer?: string;
    creator?: string;
    font?: string;
    incrementalTail?: string;
}): Uint8Array {
    const infoLines = [
        opts.producer ? `/Producer (${opts.producer})` : '',
        opts.creator ? `/Creator (${opts.creator})` : '',
        `/CreationDate (D:20261130090000+07'00')`,
    ]
        .filter(Boolean)
        .join(' ');

    const base = [
        '%PDF-1.3',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> >> endobj',
        `4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /${opts.font ?? 'Helvetica'} >> endobj`,
        `5 0 obj << ${infoLines} >> endobj`,
        'trailer << /Root 1 0 R /Info 5 0 R >>',
        'startxref',
        '0',
        '%%EOF',
    ].join('\n');

    const full = opts.incrementalTail ? `${base}\n${opts.incrementalTail}` : base;
    return new TextEncoder().encode(full);
}

describe('validateSapStockOpnamePdf', () => {
    it('rejects non-PDF files', () => {
        const res = validateSapStockOpnamePdf(new TextEncoder().encode('hello world'));
        expect(res.isValid).toBe(false);
        expect(res.status).toBe('REJECTED_INVALID_PDF');
    });

    it('accepts authentic untouched SAP NetWeaver Form ZTAMMLS00007 PDF', () => {
        const bytes = makeMinimalPdf({
            producer: 'SAP NetWeaver 753',
            creator: 'Form ZTAMMLS00007 EN',
            font: 'Helvetica-Bold',
        });
        const res = validateSapStockOpnamePdf(bytes);
        expect(res.isValid).toBe(true);
        expect(res.status).toBe('AUTHENTIC_SAP');
        expect(res.eofCount).toBe(1);
        expect(res.sha256).toMatch(/^[a-f0-9]{64}$/);
    });

    it('rejects Microsoft Print To PDF exports', () => {
        const bytes = makeMinimalPdf({
            producer: 'Microsoft: Print To PDF',
            font: 'CIDFont+F1',
        });
        const res = validateSapStockOpnamePdf(bytes);
        expect(res.isValid).toBe(false);
        expect(res.status).toBe('REJECTED_NON_SAP');
    });

    it('rejects SAP PDFs containing non-Helvetica fonts in base revision', () => {
        const bytes = makeMinimalPdf({
            producer: 'SAP NetWeaver 753',
            creator: 'Form ZTAMMLS00007 EN',
            font: 'ArialMT',
        });
        const res = validateSapStockOpnamePdf(bytes);
        expect(res.isValid).toBe(false);
        expect(res.status).toBe('REJECTED_EDITED');
    });

    it('rejects SAP PDFs with text/font incremental edits after first %%EOF', () => {
        const bytes = makeMinimalPdf({
            producer: 'SAP NetWeaver 753',
            creator: 'Form ZTAMMLS00007 EN',
            incrementalTail:
                '6 0 obj << /Type /Font /BaseFont /Helvetica >> endobj\ntrailer << /Prev 100 >>\nstartxref\n200\n%%EOF',
        });
        const res = validateSapStockOpnamePdf(bytes);
        expect(res.isValid).toBe(false);
        expect(res.status).toBe('REJECTED_EDITED');
    });

    it('accepts SAP PDF with pure image/annotation signature stamp and truncates authoritativeBytes to base revision', () => {
        const bytes = makeMinimalPdf({
            producer: 'SAP NetWeaver 753',
            creator: 'Form ZTAMMLS00007 EN',
            incrementalTail:
                '6 0 obj << /Type /Annot /Subtype /SignatureStamp >> endobj\ntrailer << /Prev 100 >>\nstartxref\n200\n%%EOF',
        });
        const res = validateSapStockOpnamePdf(bytes);
        expect(res.isValid).toBe(true);
        expect(res.status).toBe('AUTHENTIC_SAP_SIGNED_STAMP');
        expect(res.eofCount).toBe(2);
        const baseText = new TextDecoder().decode(res.authoritativeBytes);
        expect(baseText).not.toContain('SignatureStamp');
    });

    it('validates real sample PDFs in tmp/ when present', () => {
        const tubanPath = join(process.cwd(), 'tmp', 'Tuban.pdf');
        if (existsSync(tubanPath)) {
            const res = validateSapStockOpnamePdf(readFileSync(tubanPath));
            expect(res.isValid).toBe(true);
            expect(res.status).toBe('AUTHENTIC_SAP');
        }

        const gresikPath = join(process.cwd(), 'tmp', 'GRESIKI - BA SO SAP 30 NOV 2026.pdf');
        if (existsSync(gresikPath)) {
            const res = validateSapStockOpnamePdf(readFileSync(gresikPath));
            expect(res.isValid).toBe(true);
            expect(res.status).toBe('AUTHENTIC_SAP_SIGNED_STAMP');
        }

        const bojonegoroPath = join(process.cwd(), 'tmp', 'Bojonegoro.pdf');
        if (existsSync(bojonegoroPath)) {
            const res = validateSapStockOpnamePdf(readFileSync(bojonegoroPath));
            expect(res.isValid).toBe(false);
            expect(res.status).toBe('REJECTED_NON_SAP');
        }
    });
});
