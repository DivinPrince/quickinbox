-- A send-only domain (e.g. notify.example.com for no-reply@) never accepts
-- mail: inbound routing refuses it instead of storing it or treating it as
-- unrouted. Every existing domain keeps receiving.
ALTER TABLE domains ADD COLUMN receives_mail INTEGER NOT NULL DEFAULT 1 CHECK (receives_mail IN (0, 1));
