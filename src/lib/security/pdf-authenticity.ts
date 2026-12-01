import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';

export type PdfAuthenticityStatus =
    | 'AUTHENTIC_SAP'
    | 'AUTHENTIC_SAP_SIGNED_STAMP'
    | 'REJECTED_NON_SAP'
    | 'REJECTED_EDITED'
    | 'REJECTED_INVALID_PDF';

export interface PdfAuthenticityResult {
    isValid: boolean;
    status: PdfAuthenticityStatus;
    sha256: string;
    producer: string | null;
    creator: string | null;
    creationDate: string | null;
    modDate: string | null;
    eofCount: number;
    reasons: string[];
    /** Untouched base PDF revision (up to first %%EOF) for authoritative parsing */
    authoritativeBytes: Uint8Array;
}

const MAX_STREAM_INFLATE_BYTES = 2 * 1024 * 1024; // 2MB safety cap per stream

function extractFirstMatch(text: string, regex: RegExp): string | null {
    const match = regex.exec(text);
    return match?.[1]?.trim() || null;
}

function extractAllMatches(text: string, regex: RegExp): string[] {
    const results = new Set<string>();
    const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
    const globalRe = new RegExp(regex.source, flags);
    let match = globalRe.exec(text);
    while (match !== null) {
        const val = match[1]?.trim();
        if (val) results.add(val);
        match = globalRe.exec(text);
    }
    return Array.from(results);
}

function findEofOffsets(buf: Buffer): number[] {
    const marker = Buffer.from('%%EOF', 'latin1');
    const offsets: number[] = [];
    let pos = 0;
    while (pos < buf.length) {
        const idx = buf.indexOf(marker, pos);
        if (idx === -1) break;
        offsets.push(idx + marker.length);
        pos = idx + marker.length;
    }
    return offsets;
}

function collectDecompressedText(buf: Buffer): string {
    const rawText = buf.toString('latin1');
    const parts: string[] = [rawText];

    const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let match = streamRe.exec(rawText);
    while (match !== null) {
        const streamSlice = match[1];
        if (streamSlice && streamSlice.length <= MAX_STREAM_INFLATE_BYTES) {
            try {
                const inflated = inflateSync(Buffer.from(streamSlice, 'latin1'));
                parts.push(inflated.toString('latin1'));
            } catch {
                // Not a FlateDecode stream or compressed image stream; skip safely
            }
        }
        match = streamRe.exec(rawText);
    }

    return parts.join('\n');
}

/**
 * Validates that an uploaded BA Stock Opname PDF is an authentic SAP NetWeaver
 * (Form ZTAMMLS00007) export and has not been altered via Print-to-PDF,
 * scan-to-PDF, or text-editing incremental updates.
 */
export function validateSapStockOpnamePdf(
    fileData: ArrayBuffer | Uint8Array,
    options: { allowSignatureStampIncremental?: boolean } = {}
): PdfAuthenticityResult {
    const allowSignatureStamp = options.allowSignatureStampIncremental ?? true;
    const bytes = fileData instanceof Uint8Array ? fileData : new Uint8Array(fileData);
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sha256 = createHash('sha256').update(buf).digest('hex');

    const header = buf.subarray(0, 16).toString('latin1');
    if (!header.startsWith('%PDF-')) {
        return {
            isValid: false,
            status: 'REJECTED_INVALID_PDF',
            sha256,
            producer: null,
            creator: null,
            creationDate: null,
            modDate: null,
            eofCount: 0,
            reasons: ['File bukan dokumen PDF yang valid (header %PDF- tidak ditemukan).'],
            authoritativeBytes: bytes,
        };
    }

    const eofOffsets = findEofOffsets(buf);
    const eofCount = eofOffsets.length;
    if (eofCount === 0) {
        return {
            isValid: false,
            status: 'REJECTED_INVALID_PDF',
            sha256,
            producer: null,
            creator: null,
            creationDate: null,
            modDate: null,
            eofCount: 0,
            reasons: ['Struktur PDF korup atau tidak memiliki penanda %%EOF.'],
            authoritativeBytes: bytes,
        };
    }

    const baseEndOffset = eofOffsets[0];
    const baseBuf = buf.subarray(0, baseEndOffset);
    const authoritativeBytes = new Uint8Array(
        baseBuf.buffer,
        baseBuf.byteOffset,
        baseBuf.byteLength
    );
    const baseText = collectDecompressedText(baseBuf);

    const producer =
        extractFirstMatch(baseText, /\/Producer\s*\(([^)]{1,160})\)/) ??
        extractFirstMatch(baseText, /<pdf:Producer>([^<]{1,160})<\/pdf:Producer>/);
    const creator =
        extractFirstMatch(baseText, /\/Creator\s*\(([^)]{1,160})\)/) ??
        extractFirstMatch(baseText, /<xmp:CreatorTool>([^<]{1,160})<\/xmp:CreatorTool>/);
    const creationDate =
        extractFirstMatch(baseText, /\/CreationDate\s*\(([^)]{1,80})\)/) ??
        extractFirstMatch(baseText, /<xmp:CreateDate>([^<]{1,80})<\/xmp:CreateDate>/);
    const modDate =
        extractFirstMatch(buf.toString('latin1'), /\/ModDate\s*\(([^)]{1,80})\)/) ??
        extractFirstMatch(baseText, /<xmp:ModifyDate>([^<]{1,80})<\/xmp:ModifyDate>/);

    const reasons: string[] = [];

    const isSapProducer = Boolean(producer && /sap\s+netweaver/i.test(producer));
    const isSapCreator = Boolean(creator && /ztammls00007/i.test(creator));

    if (!isSapProducer || !isSapCreator) {
        if (producer) {
            reasons.push(
                `Dokumen bukan ekspor asli SAP NetWeaver (terdeteksi Producer: "${producer}"${creator ? `, Creator: "${creator}"` : ''}).`
            );
        } else {
            reasons.push(
                'Dokumen tidak memiliki metadata asli SAP NetWeaver (kemungkinan hasil scan gambar atau ekspor ulang).'
            );
        }
        return {
            isValid: false,
            status: 'REJECTED_NON_SAP',
            sha256,
            producer,
            creator,
            creationDate,
            modDate,
            eofCount,
            reasons,
            authoritativeBytes,
        };
    }

    // Check base revision fonts: SAP Form ZTAMMLS00007 uses standard Helvetica fonts
    const baseFonts = extractAllMatches(baseText, /\/BaseFont\s*\/([A-Za-z0-9_+,-]{2,80})/);
    const nonSapFonts = baseFonts.filter((font) => !/^Helvetica/i.test(font));
    if (nonSapFonts.length > 0) {
        reasons.push(
            `Terdeteksi font non-standar SAP pada dokumen dasar (${nonSapFonts.slice(0, 3).join(', ')}).`
        );
        return {
            isValid: false,
            status: 'REJECTED_EDITED',
            sha256,
            producer,
            creator,
            creationDate,
            modDate,
            eofCount,
            reasons,
            authoritativeBytes,
        };
    }

    // Check incremental updates (%%EOF > 1)
    if (eofCount > 1) {
        const tailBuf = buf.subarray(baseEndOffset);
        const tailText = collectDecompressedText(tailBuf);
        const tailAddsFonts = /\/BaseFont\b|\/Type\s*\/Font\b/.test(tailText);
        const tailIsOnlyStampOrAnnot =
            /\/Type\s*\/Annot\b|\/Subtype\s*\/Image\b|\/Subtype\s*\/SignatureStamp\b/.test(
                tailText
            );

        if (eofCount > 2 || !allowSignatureStamp || tailAddsFonts || !tailIsOnlyStampOrAnnot) {
            reasons.push(
                `Terdeteksi ${eofCount - 1} perubahan tambahan (incremental update) setelah dokumen diekspor dari SAP.`
            );
            return {
                isValid: false,
                status: 'REJECTED_EDITED',
                sha256,
                producer,
                creator,
                creationDate,
                modDate,
                eofCount,
                reasons,
                authoritativeBytes,
            };
        }

        return {
            isValid: true,
            status: 'AUTHENTIC_SAP_SIGNED_STAMP',
            sha256,
            producer,
            creator,
            creationDate,
            modDate,
            eofCount,
            reasons: [],
            authoritativeBytes,
        };
    }

    return {
        isValid: true,
        status: 'AUTHENTIC_SAP',
        sha256,
        producer,
        creator,
        creationDate,
        modDate,
        eofCount,
        reasons: [],
        authoritativeBytes,
    };
}
