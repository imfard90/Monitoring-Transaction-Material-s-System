import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();

vi.mock('@/lib/redis', () => ({
    redis: {
        get: vi.fn(async (key: string) => store.get(key) ?? null),
        set: vi.fn(async (key: string, value: string) => {
            store.set(key, value);
            return 'OK';
        }),
        del: vi.fn(async (key: string) => {
            return store.delete(key) ? 1 : 0;
        }),
    },
}));

vi.mock('@/lib/logger', () => ({
    actionLogger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    },
}));

import {
    assertCanAttemptLensaLogin,
    classifyLensaLoginFailure,
    clearLensaAuthGuards,
    LensaAuthError,
    recordLensaAuthFailure,
    recordLensaAuthSuccess,
} from '@/lib/lensa-scraper/lensa-auth-guard';

describe('lensa-auth-guard anti-lockout circuit breaker', () => {
    beforeEach(() => {
        store.clear();
        vi.clearAllMocks();
    });

    it('classifies locked SSO banners separately from wrong password failures', () => {
        expect(
            classifyLensaLoginFailure('User / Password Anda Terkunci, Silahkan Update di SSO')
        ).toBe('LENSA_ACCOUNT_LOCKED');
        expect(classifyLensaLoginFailure('Account is locked due to multiple failures')).toBe(
            'LENSA_ACCOUNT_LOCKED'
        );
        expect(classifyLensaLoginFailure('Username atau password salah')).toBe(
            'LENSA_INVALID_CREDENTIALS'
        );
    });

    it('blocks retrying the same failed credential while allowing failback to a different password on the same username (Tuban case)', async () => {
        await recordLensaAuthFailure({
            username: '21970126',
            password: 'wrong_pic1_password',
            code: 'LENSA_INVALID_CREDENTIALS',
            message: 'Password salah',
        });

        // Same (username, wrong_password) MUST be rejected before touching SSO again
        await expect(
            assertCanAttemptLensaLogin('21970126', 'wrong_pic1_password')
        ).rejects.toMatchObject({
            name: 'LensaAuthError',
            code: 'LENSA_AUTH_COOLDOWN',
        });

        // Different password on the SAME username (PIC 2) is allowed once for failback
        await expect(
            assertCanAttemptLensaLogin('21970126', 'valid_pic2_password')
        ).resolves.toBeUndefined();

        // Once PIC 2 succeeds, strike state is cleared cleanly
        await recordLensaAuthSuccess('21970126', 'valid_pic2_password');
        await expect(
            assertCanAttemptLensaLogin('21970126', 'valid_pic2_password')
        ).resolves.toBeUndefined();
    });

    it('stops before 3rd wrong password attempt on the same username to prevent SSO lockout', async () => {
        await recordLensaAuthFailure({
            username: '21970126',
            password: 'wrong_password_1',
            code: 'LENSA_INVALID_CREDENTIALS',
            message: 'Password 1 salah',
        });

        // 2nd distinct password allowed
        await expect(
            assertCanAttemptLensaLogin('21970126', 'wrong_password_2')
        ).resolves.toBeUndefined();

        await recordLensaAuthFailure({
            username: '21970126',
            password: 'wrong_password_2',
            code: 'LENSA_INVALID_CREDENTIALS',
            message: 'Password 2 salah',
        });

        // 3rd distinct attempt MUST be blocked before reaching SSO's 3-strike lock limit
        await expect(
            assertCanAttemptLensaLogin('21970126', 'any_third_password')
        ).rejects.toMatchObject({
            name: 'LensaAuthError',
            code: 'LENSA_AUTH_COOLDOWN',
        });
    });

    it('immediately locks out all attempts for a username reported locked by SSO until cleared in profile', async () => {
        store.set('lensa_session:21970126', JSON.stringify([{ name: 'sid', value: 'old' }]));

        await recordLensaAuthFailure({
            username: '21970126',
            password: 'wrong_password_1',
            code: 'LENSA_INVALID_CREDENTIALS',
            message: 'Password salah',
        });

        await recordLensaAuthFailure({
            username: '21970126',
            password: 'other_password',
            code: 'LENSA_ACCOUNT_LOCKED',
            message: 'User / Password Anda Terkunci, Silahkan Update di SSO',
        });

        expect(store.has('lensa_session:21970126')).toBe(false);

        await expect(assertCanAttemptLensaLogin('21970126', 'other_password')).rejects.toThrow(
            LensaAuthError
        );
        await expect(
            assertCanAttemptLensaLogin('21970126', 'other_password')
        ).rejects.toMatchObject({
            code: 'LENSA_ACCOUNT_LOCKED',
        });

        // Saving updated password in profile clears lock/session while keeping prior wrong password digest blocked
        await clearLensaAuthGuards('21970126', 'other_password');
        await expect(
            assertCanAttemptLensaLogin('21970126', 'other_password')
        ).resolves.toBeUndefined();
        await expect(
            assertCanAttemptLensaLogin('21970126', 'wrong_password_1')
        ).rejects.toMatchObject({
            code: 'LENSA_AUTH_COOLDOWN',
        });
    });
});
