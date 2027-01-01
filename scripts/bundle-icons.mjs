import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const bundledPath = path.join(rootDir, 'src', 'lib', 'icons', 'bundled-icons.json');

const ICON_KEY_RE = /(?:solar|lucide|mdi|ri):[a-zA-Z0-9-]+/g;
const TEXT_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css']);

function scanDirectoryIcons(dir, iconSet) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.next') continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            scanDirectoryIcons(fullPath, iconSet);
            continue;
        }
        if (!TEXT_EXTS.has(path.extname(entry.name))) continue;
        const content = fs.readFileSync(fullPath, 'utf-8');
        const matches = content.match(ICON_KEY_RE);
        if (matches) {
            for (const match of matches) {
                iconSet.add(match);
            }
        }
    }
}

function collectReferencedIcons() {
    const iconSet = new Set();
    scanDirectoryIcons(path.join(rootDir, 'src'), iconSet);
    return Array.from(iconSet).sort();
}

function sortRecordKeys(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
    const sorted = {};
    for (const key of Object.keys(record).sort()) {
        sorted[key] = record[key];
    }
    return sorted;
}

function verifyBundledIcons() {
    console.log('[bundle-icons] Verifying src/ icon keys against local bundle...');
    if (!fs.existsSync(bundledPath)) {
        throw new Error(
            `Local icon bundle not found at ${path.relative(rootDir, bundledPath)}. Run 'pnpm icons:bundle'.`
        );
    }

    const referencedIcons = collectReferencedIcons();
    const collections = JSON.parse(fs.readFileSync(bundledPath, 'utf-8'));
    const bundledSet = new Set();

    for (const col of collections) {
        for (const name of Object.keys(col.icons || {})) {
            bundledSet.add(`${col.prefix}:${name}`);
        }
        for (const alias of Object.keys(col.aliases || {})) {
            bundledSet.add(`${col.prefix}:${alias}`);
        }
    }

    const missing = referencedIcons.filter((icon) => !bundledSet.has(icon));
    if (missing.length > 0) {
        throw new Error(
            `Icons referenced in src/ but missing from bundled-icons.json: ${missing.join(', ')}. Run 'pnpm icons:bundle' on dev and commit the updated bundle.`
        );
    }

    console.log(
        `[bundle-icons] Verified ${referencedIcons.length} icons are bundled in ${path.relative(rootDir, bundledPath)}.`
    );
}

async function bundleIcons() {
    console.log('[bundle-icons] Scanning src/ for icon keys...');
    const referencedIcons = collectReferencedIcons();
    const grouped = {};

    for (const icon of referencedIcons) {
        const [prefix, name] = icon.split(':');
        if (!grouped[prefix]) grouped[prefix] = new Set();
        grouped[prefix].add(name);
    }

    const collections = [];
    let totalIcons = 0;

    for (const prefix of Object.keys(grouped).sort()) {
        const names = Array.from(grouped[prefix]).sort();
        console.log(`[bundle-icons] Fetching ${names.length} icons for prefix "${prefix}"...`);
        const url = `https://api.iconify.design/${prefix}.json?icons=${names.join(',')}`;
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`Failed to fetch icons for prefix ${prefix}: ${response.statusText}`);
        }
        const json = await response.json();
        if (json.not_found && json.not_found.length > 0) {
            throw new Error(
                `[bundle-icons] Icons not found in "${prefix}": ${json.not_found.join(', ')}. Please verify icon names in code.`
            );
        }
        // Strip volatile upstream lastModified so repeated builds/fetches stay deterministic in Git.
        const { lastModified: _ignoredLastModified, ...stableJson } = json;
        if (stableJson.aliases) {
            stableJson.aliases = sortRecordKeys(stableJson.aliases);
        }
        if (stableJson.icons) {
            stableJson.icons = sortRecordKeys(stableJson.icons);
        }

        const iconCount = Object.keys(stableJson.icons || {}).length;
        totalIcons += iconCount;
        collections.push(stableJson);
    }

    const outputDir = path.dirname(bundledPath);
    if (!fs.existsSync(outputDir)) {
        fs.mkdirSync(outputDir, { recursive: true });
    }

    const nextContent = `${JSON.stringify(collections, null, 2)}\n`;
    const prevContent = fs.existsSync(bundledPath) ? fs.readFileSync(bundledPath, 'utf-8') : null;
    if (prevContent === nextContent) {
        console.log(
            `[bundle-icons] Bundle is already up to date (${totalIcons} icons in ${path.relative(rootDir, bundledPath)}).`
        );
        return;
    }

    fs.writeFileSync(bundledPath, nextContent, 'utf-8');

    console.log(
        `[bundle-icons] Successfully bundled ${totalIcons} icons into ${path.relative(rootDir, bundledPath)}`
    );
}

const isVerifyOnly = process.argv.includes('--verify') || process.argv.includes('--check');

Promise.resolve()
    .then(() => (isVerifyOnly ? verifyBundledIcons() : bundleIcons()))
    .catch((err) => {
        console.error('[bundle-icons] Error:', err);
        process.exit(1);
    });
