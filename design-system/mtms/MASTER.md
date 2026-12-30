# Design System Master File

> **LOGIC:** When building a specific page, first check `design-system/pages/[page-name].md`.
> If that file exists, its rules **override** this Master file.
> If not, strictly follow the rules below.

---

**Project:** MTMS
**Generated:** 2026-12-30 15:15:21
**Category:** Inventory & Stock Management
**Design Dials:** Variance 4/10 (Balanced / Modern) | Motion 3/10 (Subtle) | Density 8/10 (Dense / Dashboard)

---

## Global Rules

### Color Palette (Authoritative Tokens — `src/app/css/globals.css`)

#### Light Mode (`:root`)
| Role | Hex | CSS Variable | Notes |
|------|-----|--------------|-------|
| Primary | `#1E40AF` | `--primary` (`--color-primary`) | Blue 800 — main brand & interactive actions (WCAG AA) |
| On Primary | `#FFFFFF` | `--primary-foreground` | High contrast on `#1E40AF` |
| Secondary | `#3B82F6` | `--secondary` (`--color-secondary`) | Blue 500 — secondary accents & charts |
| Accent / Light Primary | `color-mix(in oklab, var(--primary) 12%, transparent)` | `--accent` / `--lightprimary` | Tinted surface with `--primary` foreground |
| Background (Canvas) | `#F8FAFC` | `--background` (`--color-background`) | Slate 50 |
| Foreground | `#0F172A` | `--foreground` (`--color-foreground`) | Slate 900 |
| Card / Popover | `#FFFFFF` | `--card` / `--popover` | Pure white elevated surfaces |
| Muted | `#F1F5F9` | `--muted` | Slate 100 |
| Muted Foreground | `#475569` | `--muted-foreground` / `--bodytext` | Slate 600 — WCAG AA ≥ 4.5:1 on light & tinted surfaces |
| Border / Input | `#E2E8F0` | `--border` / `--input` | Slate 200 |
| Success | `#065F46` | `--success` | Emerald 800 (WCAG AA ≥ 4.5:1) |
| Info | `#0369A1` | `--info` | Sky 700 (WCAG AA) |
| Warning | `#92400E` | `--warning` | Amber 800 (WCAG AA ≥ 4.5:1 on light & tinted badges) |
| Destructive / Error | `#B91C1C` | `--destructive` / `--error` | Red 700 (WCAG AA ≥ 4.5:1 on light, white & tinted surfaces) |

#### Dark Mode (`.dark`)
| Role | Hex | CSS Variable |
|------|-----|--------------|
| Background | `#020617` | `--background` / `--sidebar` (Slate 950) |
| Card / Popover | `#0F172A` | `--card` / `--popover` (Slate 900) |
| Foreground | `#F8FAFC` | `--foreground` (Slate 50) |
| Primary | `#2563EB` | `--primary` (Blue 600 — WCAG AA ≥ 4.5:1 with white text) |
| Destructive | `#EF4444` | `--destructive` (Red 500 — WCAG AA ≥ 4.5:1 on `#0F172A`, paired with `#020617` `--destructive-foreground`) |
| Muted / Border | `#1E293B` | `--muted` / `--border` / `--input` (Slate 800) |
| Muted Foreground | `#94A3B8` | `--muted-foreground` / `--bodytext` (Slate 400) |
| Accent | `#1E293B` | `--accent` (with `#F8FAFC` `--accent-foreground`) |

**Radius & Shadows:** `--radius: 6px` (dense operational UI); `--shadow-sm/md/lg` defined in `@theme`.

### Typography (`next/font/google`)

- **Primary Font Family (Single-Family System):** `Plus Jakarta Sans` (`next/font/google`, `display: 'swap'`, `--font-plus-jakarta`)
- **Weight Scale:** `400` Body/Table cells (`line-height: 1.4–1.5`), `500` Labels/Nav, `600` Card titles/Buttons/Table headers, `700` Section & Page headings (`line-height: 1.15–1.25`).
- **Tabular Figures:** Gunakan `tabular-nums` pada angka stok, KPI, kuantitas material, dan kolom numerik tabel agar kolom sejajar saat scan cepat.
- **No External Font `<link>`:** Wajib melalui `next/font/google` di `src/app/layout.tsx` (selaras CSP `font-src 'self' data:`).

### Spacing Variables

*Density: 8/10 — Dense / Dashboard*

| Token | Value | Usage |
|-------|-------|-------|
| `--space-xs` | `2px` / `0.125rem` | Tight gaps |
| `--space-sm` | `4px` / `0.25rem` | Icon gaps, inline spacing |
| `--space-md` | `8px` / `0.5rem` | Standard padding |
| `--space-lg` | `12px` / `0.75rem` | Section padding |
| `--space-xl` | `16px` / `1rem` | Large gaps |
| `--space-2xl` | `24px` / `1.5rem` | Section margins |
| `--space-3xl` | `32px` / `2rem` | Hero padding |

### Shadow Depths

| Level | Value | Usage |
|-------|-------|-------|
| `--shadow-sm` | `0 1px 2px rgba(0,0,0,0.05)` | Subtle lift |
| `--shadow-md` | `0 4px 6px rgba(0,0,0,0.1)` | Cards, buttons |
| `--shadow-lg` | `0 10px 15px rgba(0,0,0,0.1)` | Modals, dropdowns |
| `--shadow-xl` | `0 20px 25px rgba(0,0,0,0.15)` | Hero images, featured cards |

---

## Component Specs & Implementation Rules (Ponytail + MTMS Primitives)

- Gunakan primitif di `src/components/ui/*` (`Button`, `Card`, `Input`, `Select`, `SearchField`, `Dialog`, `Badge`, `Table`, `Skeleton`) + `DataTable` di `src/app/components/shared/`.
- Jangan membuat wrapper seperti `CardBox` atau kelas mentah `.btn-primary` / `.card` yang menduplikasi primitif Tailwind + CVA eksisting.
- Gunakan token semantik (`bg-card`, `text-foreground`, `text-muted-foreground`, `border-border`, `bg-primary text-primary-foreground`) alih-alih nilai hex hardcoded di komponen.
- **Ikon:** Utamakan `lucide-react` untuk fitur baru; setiap ikon `@iconify/react` wajib terdaftar via `pnpm icons:bundle`.

---

## Style Guidelines

**Style:** Flat Design

**Keywords:** 2D, minimalist, bold colors, no shadows, clean lines, simple shapes, typography-focused, modern, icon-heavy

**Best For:** Web apps, mobile apps, cross-platform, startup MVPs, user-friendly, SaaS, dashboards, corporate

**Key Effects:** No gradients/shadows, simple hover (color/opacity shift), fast loading, clean transitions (150-200ms ease), minimal icons

### Page Pattern

**Pattern Name:** App Shell (Sidebar + Filterable Data Table + Detail Panel)

- **Conversion Strategy:** Internal application workflow — optimize for scan speed, keyboard navigation, and data density rather than marketing conversion.
- **CTA Placement:** Toolbar action buttons (no marketing hero or trial CTA)
- **Section Order:** Sidebar / Top Navigation > Filter & Search Bar > KPI / Status Strip > Primary Data Table > Detail Panel

---

## Motion

**Subtle Operational Transitions (Motion 3/10):**
- Gunakan transisi CSS Tailwind (`transition-colors duration-150`, `tw-animate-css` `animate-in fade-in`) untuk hover, focus, dialog, dan state shift tanpa menambah library baru (seperti GSAP).
- Hormati `@media (prefers-reduced-motion: reduce)` yang sudah terpasang global di `src/app/css/globals.css`.
- Hindari animasi setiap baris tabel atau dekorasi looping yang memperlambat pemindaian data transaksi.

---

## Anti-Patterns (Do NOT Use)

- ❌ Excessive decoration
- ❌ Complex shadows
- ❌ 3D effects

### Additional Forbidden Patterns

- ❌ **Emojis as icons** — Use SVG icons (Heroicons, Lucide, Simple Icons)
- ❌ **Missing cursor:pointer** — All clickable elements must have cursor:pointer
- ❌ **Layout-shifting hovers** — Avoid scale transforms that shift layout
- ❌ **Low contrast text** — Maintain 4.5:1 minimum contrast ratio
- ❌ **Instant state changes** — Always use transitions (150-300ms)
- ❌ **Invisible focus states** — Focus states must be visible for a11y

---

## Pre-Delivery Checklist

Before delivering any UI code, verify:

- [ ] No emojis used as icons (use SVG instead)
- [ ] All icons from consistent icon set (Heroicons/Lucide)
- [ ] `cursor-pointer` on all clickable elements
- [ ] Hover states with smooth transitions (150-300ms)
- [ ] Light mode: text contrast 4.5:1 minimum
- [ ] Focus states visible for keyboard navigation
- [ ] `prefers-reduced-motion` respected
- [ ] Responsive: 375px, 768px, 1024px, 1440px
- [ ] No content hidden behind fixed navbars
- [ ] No horizontal scroll on mobile
