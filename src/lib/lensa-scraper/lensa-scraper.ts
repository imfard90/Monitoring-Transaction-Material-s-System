/**
 * Lensa Scraper Engine Barrel Re-Export (Modular Architecture)
 *
 * Logika terbagi ke:
 * - lensa-browser.ts: Browser lifecycle, context pooling, session recovery, cookie sharing, safe navigation
 * - lensa-out-scraper.ts: Scraping reservasi dan Out SAP (header & detail)
 * - lensa-wo-scraper.ts: Scraping Work Order (WO) teknisi (header & detail, BAPB PDF fallback)
 * - lensa-wo-helpers.ts: Helper murni pemrosesan WO, cutoff, regex rejected, kandidat prioritas
 * - lensa-stock-scraper.ts: Scraping saldo stok fisik teknisi
 */

export * from './lensa-browser';
export {
    allBeforeCutoffOut,
    isBeforeCutoffOut,
    isWithinCutoffOut,
    type OutLensaHeader,
} from './lensa-out-scraper';
export type { StockTeknisiLensa } from './lensa-stock-scraper';
export { scrapeStockTeknisiOnPage } from './lensa-stock-scraper';
export { runIntechBatchWithWinFallback } from './lensa-win-bridge';
export * from './lensa-wo-helpers';
export type {
    MissingWOGiScrapeResult,
    MissingWOGiTarget,
    RejectedWOLensaItem,
    WOLensaHeader,
} from './lensa-wo-scraper';

import {
    scrapeLensaDetails as pwScrapeLensaDetails,
    scrapeLensaHeaders as pwScrapeLensaHeaders,
    scrapeReservation as pwScrapeReservation,
} from './lensa-out-scraper';
import { scrapeStockTeknisi as pwScrapeStockTeknisi } from './lensa-stock-scraper';
import {
    runIntechSingleWithWinFallback,
    runOutDetailsWithWinFallback,
    runOutHeadersWithWinFallback,
    runReservationWithWinFallback,
    runWoDetailsWithWinFallback,
    runWoGiBackfillWithWinFallback,
    runWoHeadersWithWinFallback,
    runWoNightlyWithWinFallback,
    runWoSearchSingleWithWinFallback,
} from './lensa-win-bridge';
import {
    scrapeMissingWOGiHeaders as pwScrapeMissingWOGiHeaders,
    scrapeWOLensaDetails as pwScrapeWOLensaDetails,
    scrapeWOLensaHeaders as pwScrapeWOLensaHeaders,
    scrapeWOLensaHeadersByNik as pwScrapeWOLensaHeadersByNik,
    searchSingleWOLensaHeader as pwSearchSingleWOLensaHeader,
} from './lensa-wo-scraper';

export const scrapeLensaHeaders: typeof pwScrapeLensaHeaders = async (
    existingHeaderIds,
    customUsername,
    customPassword,
    perpage = 20
) => {
    return runOutHeadersWithWinFallback(
        { existingHeaderIds, customUsername, customPassword, perpage },
        () => pwScrapeLensaHeaders(existingHeaderIds, customUsername, customPassword, perpage)
    );
};

export const scrapeLensaDetails: typeof pwScrapeLensaDetails = async (
    headersToScrape,
    customUsername,
    customPassword,
    concurrency = 5
) => {
    return runOutDetailsWithWinFallback({ headersToScrape, customUsername, customPassword }, () =>
        pwScrapeLensaDetails(headersToScrape, customUsername, customPassword, concurrency)
    );
};

export const scrapeReservation: typeof pwScrapeReservation = async (
    id,
    customUsername,
    customPassword
) => {
    return runReservationWithWinFallback({ id, customUsername, customPassword }, () =>
        pwScrapeReservation(id, customUsername, customPassword)
    );
};

export const scrapeStockTeknisi: typeof pwScrapeStockTeknisi = async (
    nik,
    customUsername,
    customPassword
) => {
    return runIntechSingleWithWinFallback({ nik, customUsername, customPassword }, () =>
        pwScrapeStockTeknisi(nik, customUsername, customPassword)
    );
};

export const scrapeWOLensaHeaders: typeof pwScrapeWOLensaHeaders = async (
    existingPemakaianIds,
    customUsername,
    customPassword,
    perpage,
    fullLoop,
    rejectedResults
) => {
    const resolvedPerpage = perpage ?? 100;
    const resolvedFullLoop = fullLoop ?? false;
    return runWoHeadersWithWinFallback(
        {
            existingPemakaianIds,
            customUsername,
            customPassword,
            perpage: resolvedPerpage,
            rejectedResults,
        },
        () =>
            pwScrapeWOLensaHeaders(
                existingPemakaianIds,
                customUsername,
                customPassword,
                resolvedPerpage,
                resolvedFullLoop,
                rejectedResults
            )
    );
};

export const scrapeWOLensaHeadersByNik: typeof pwScrapeWOLensaHeadersByNik = async (
    niks,
    existingPemakaianIds,
    customUsername,
    customPassword,
    perpage,
    retryLimit,
    rejectedResults,
    signal
) => {
    const resolvedPerpage = perpage ?? 100;
    const resolvedRetryLimit = retryLimit ?? 3;
    return runWoNightlyWithWinFallback(
        {
            niks,
            existingPemakaianIds,
            customUsername,
            customPassword,
            perpage: resolvedPerpage,
            retryLimit: resolvedRetryLimit,
            rejectedResults,
            signal,
        },
        () =>
            pwScrapeWOLensaHeadersByNik(
                niks,
                existingPemakaianIds,
                customUsername,
                customPassword,
                resolvedPerpage,
                resolvedRetryLimit,
                rejectedResults,
                signal
            )
    );
};

export const searchSingleWOLensaHeader: typeof pwSearchSingleWOLensaHeader = async (
    query,
    customUsername,
    customPassword,
    targetPemakaianId,
    rejectedResults
) => {
    return runWoSearchSingleWithWinFallback(
        { query, customUsername, customPassword, targetPemakaianId, rejectedResults },
        () =>
            pwSearchSingleWOLensaHeader(
                query,
                customUsername,
                customPassword,
                targetPemakaianId,
                rejectedResults
            )
    );
};

export const scrapeMissingWOGiHeaders: typeof pwScrapeMissingWOGiHeaders = async (
    targets,
    customUsername,
    customPassword
) => {
    return runWoGiBackfillWithWinFallback({ targets, customUsername, customPassword }, () =>
        pwScrapeMissingWOGiHeaders(targets, customUsername, customPassword)
    );
};

export const scrapeWOLensaDetails: typeof pwScrapeWOLensaDetails = async (
    headersToSync,
    customUsername,
    customPassword,
    concurrency = 5
) => {
    return runWoDetailsWithWinFallback({ headersToSync, customUsername, customPassword }, () =>
        pwScrapeWOLensaDetails(headersToSync, customUsername, customPassword, concurrency)
    );
};
