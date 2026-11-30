ALTER TABLE domains ADD COLUMN receives_mail INTEGER NOT NULL DEFAULT 1 CHECK (receives_mail IN (0, 1));
