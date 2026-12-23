-- ============================================================================
-- Migration: 085_nte_modular_owner_lookup.sql
-- Description:
-- Mengganti enum_owner pada mas_sn_nte menjadi tabel lookup modular
-- nte_inventory.mas_owner_nte (PK owner_code + FK) agar owner vendor/konsinyasi
-- dari SCMT (mis. 'fiberhome', 'telkom akses', dll.) didukung penuh secara modular.
-- ============================================================================

CREATE TABLE IF NOT EXISTS nte_inventory.mas_owner_nte (
    owner_code     VARCHAR(50) PRIMARY KEY,
    display_label  VARCHAR(80) NOT NULL,
    is_active      BOOLEAN NOT NULL DEFAULT TRUE,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO nte_inventory.mas_owner_nte (owner_code, display_label, is_active)
VALUES
    ('telkom',       'TELKOM',       TRUE),
    ('tif',          'TIF',          TRUE),
    ('tsel',         'TSEL',         TRUE),
    ('telkom akses', 'TELKOM AKSES', TRUE),
    ('fiberhome',    'FIBERHOME',    TRUE)
ON CONFLICT (owner_code) DO UPDATE SET
    display_label = EXCLUDED.display_label,
    is_active     = TRUE;

ALTER TABLE nte_inventory.mas_sn_nte
    ALTER COLUMN owner TYPE VARCHAR(50) USING owner::text,
    ALTER COLUMN owner SET NOT NULL;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mas_sn_nte_owner_fkey') THEN
        ALTER TABLE nte_inventory.mas_sn_nte
            ADD CONSTRAINT mas_sn_nte_owner_fkey
            FOREIGN KEY (owner) REFERENCES nte_inventory.mas_owner_nte(owner_code)
            ON UPDATE CASCADE ON DELETE RESTRICT;
    END IF;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON nte_inventory.mas_owner_nte TO imam;
