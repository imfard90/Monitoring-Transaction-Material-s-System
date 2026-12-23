import crypto from 'node:crypto';
import { getLensaEncryptionKey } from './lensa-credential';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;

export interface ScmtJwtMetadata {
    userId: number | null;
    roleId: number | null;
    buRoleId: number | null;
    warehouseId: number | null;
    warehouseOwnerId: number | null;
    warehouseOwnerValue: string | null;
    schemeLogin: string | null;
    iat: string | null;
    exp: string | null;
}

/**
 * Menormalkan input token dari user (menghapus prefix Bearer, kutip, dan spasi berlebih).
 */
export function normalizeScmtBearerToken(rawInput: string): string {
    let cleaned = rawInput.trim();
    if (
        (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
        (cleaned.startsWith("'") && cleaned.endsWith("'"))
    ) {
        cleaned = cleaned.slice(1, -1).trim();
    }
    if (/^bearer\s+/i.test(cleaned)) {
        cleaned = cleaned.replace(/^bearer\s+/i, '').trim();
    }
    return cleaned.replace(/\s+/g, '');
}

/**
 * Validasi format dasar JWT tiga segmen (header.payload.signature) dan decode metadata non-rahasia.
 * Metadata tidak pernah dipakai sebagai bukti validitas autentikasi (harus tetap diverifikasi HTTP).
 */
export function parseScmtJwtMetadata(rawToken: string): ScmtJwtMetadata {
    const token = normalizeScmtBearerToken(rawToken);
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) {
        throw new Error('Format Tokenx bukan JWT yang valid (wajib header.payload.signature).');
    }

    let payloadObj: Record<string, unknown>;
    try {
        const decodedJson = Buffer.from(parts[1], 'base64url').toString('utf8');
        const parsed = JSON.parse(decodedJson) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Payload JWT bukan JSON object');
        }
        payloadObj = parsed as Record<string, unknown>;
    } catch {
        throw new Error('Payload JWT Tokenx tidak dapat didekode.');
    }

    const toNum = (v: unknown): number | null =>
        typeof v === 'number' && Number.isFinite(v) ? v : null;
    const toStr = (v: unknown): string | null =>
        typeof v === 'string' && v.trim() ? v.trim() : null;
    const toIsoEpoch = (v: unknown): string | null => {
        const n = toNum(v);
        if (n === null || n <= 0) return null;
        return new Date(n * 1000).toISOString();
    };

    return {
        userId: toNum(payloadObj.id),
        roleId: toNum(payloadObj.role_id),
        buRoleId: toNum(payloadObj.bu_role_id),
        warehouseId: toNum(payloadObj.warehouse_id),
        warehouseOwnerId: toNum(payloadObj.warehouse_owner_id),
        warehouseOwnerValue: toStr(payloadObj.warehouse_owner_value),
        schemeLogin: toStr(payloadObj.scheme_login),
        iat: toIsoEpoch(payloadObj.iat),
        exp: toIsoEpoch(payloadObj.exp),
    };
}

/**
 * Mengenkripsi Tokenx SCMT dengan AES-256-GCM (<iv-hex>:<authTag-hex>:<ciphertext-hex>).
 */
export function encryptScmtToken(plaintextToken: string): string {
    const normalized = normalizeScmtBearerToken(plaintextToken);
    if (!normalized) {
        throw new Error('Tokenx SCMT tidak boleh kosong.');
    }
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, getLensaEncryptionKey(), iv);
    const encrypted = Buffer.concat([cipher.update(normalized, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Mendekripsi Tokenx SCMT tersimpan format AES-256-GCM.
 */
export function decryptScmtToken(encryptedPayload: string): string {
    if (!encryptedPayload) {
        throw new Error('Encrypted SCMT token payload is empty');
    }
    const parts = encryptedPayload.split(':');
    if (parts.length !== 3) {
        throw new Error('Malformed encrypted SCMT token format');
    }
    const [ivHex, authTagHex, ciphertextHex] = parts;
    if (!ivHex || !authTagHex || !ciphertextHex) {
        throw new Error('Malformed encrypted SCMT token segments');
    }

    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    if (iv.length !== IV_LENGTH || authTag.length !== AUTH_TAG_LENGTH) {
        throw new Error('Invalid encrypted SCMT token length');
    }

    const decipher = crypto.createDecipheriv(ALGORITHM, getLensaEncryptionKey(), iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([
        decipher.update(Buffer.from(ciphertextHex, 'hex')),
        decipher.final(),
    ]);
    return decrypted.toString('utf8');
}
