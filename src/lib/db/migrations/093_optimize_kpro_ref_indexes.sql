-- Migration 093: Optimize K-Pro Ref Indexes & Query Performance
-- Menambah index komposit pada public.data_kpro untuk halaman /reference/kpro-ref
-- agar query pagination, filter datel_baru, dan pencarian ILIKE tidak melakukan Seq Scan.
--
-- Rollback (jika diperlukan):
--   DROP INDEX IF EXISTS public.idx_kpro_district_tif_statusdate_id;
--   DROP INDEX IF EXISTS public.idx_kpro_district_tif_datel_statusdate_id;
--   DROP INDEX IF EXISTS public.idx_kpro_lamongan_search_trgm;

-- 1. Index komposit untuk query default & paginasi (/reference/kpro-ref):
--    WHERE district_tif = 'LAMONGAN' AND statusdate >= ... ORDER BY statusdate DESC NULLS LAST, id DESC LIMIT 20
CREATE INDEX IF NOT EXISTS idx_kpro_district_tif_statusdate_id
    ON public.data_kpro (district_tif, statusdate DESC NULLS LAST, id DESC);

-- 2. Index komposit untuk dropdown filter datel_baru & query terfilter per datel
CREATE INDEX IF NOT EXISTS idx_kpro_district_tif_datel_statusdate_id
    ON public.data_kpro (district_tif, datel_baru, statusdate DESC NULLS LAST, id DESC);

-- 3. Partial GIN trigram index untuk mempercepat pencarian ILIKE 5 kolom pada district_tif = 'LAMONGAN'
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
        EXECUTE $idx$
            CREATE INDEX IF NOT EXISTS idx_kpro_lamongan_search_trgm
            ON public.data_kpro
            USING gin (
                (
                    COALESCE(wonum::text, '') || ' ' ||
                    COALESCE(scorderno::text, '') || ' ' ||
                    COALESCE(sto::text, '') || ' ' ||
                    COALESCE(servicenum::text, '') || ' ' ||
                    COALESCE(package_name::text, '')
                ) gin_trgm_ops
            )
            WHERE district_tif = 'LAMONGAN'
        $idx$;
    END IF;
END $$;

-- 4. Perbarui statistik planner PostgreSQL untuk public.data_kpro
ANALYZE public.data_kpro;
