ALTER TABLE domains ADD COLUMN inbound_provider_kind TEXT CHECK (inbound_provider_kind IN ('resend', 'cloudflare', 'nightmail'));
ALTER TABLE domains ADD COLUMN outbound_provider_kind TEXT CHECK (outbound_provider_kind IN ('resend', 'cloudflare', 'nightmail'));
UPDATE domains SET inbound_provider_kind = inbound_provider, outbound_provider_kind = outbound_provider;
ALTER TABLE emails ADD COLUMN transport_kind TEXT CHECK (transport_kind IN ('resend', 'cloudflare', 'nightmail'));
ALTER TABLE emails ADD COLUMN inbound_completed_at TEXT;
ALTER TABLE emails ADD COLUMN inbound_attachment_attempts INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER domains_legacy_provider_insert AFTER INSERT ON domains
WHEN NEW.inbound_provider IS NOT NULL OR NEW.outbound_provider IS NOT NULL
BEGIN
	UPDATE domains SET inbound_provider_kind = COALESCE(NEW.inbound_provider_kind, NEW.inbound_provider),
		outbound_provider_kind = COALESCE(NEW.outbound_provider_kind, NEW.outbound_provider) WHERE id = NEW.id;
END;

CREATE TRIGGER domains_legacy_provider_update AFTER UPDATE OF inbound_provider, outbound_provider ON domains
WHEN NEW.inbound_provider IS NOT OLD.inbound_provider OR NEW.outbound_provider IS NOT OLD.outbound_provider
BEGIN
	UPDATE domains SET inbound_provider_kind = CASE WHEN NEW.inbound_provider IS NOT OLD.inbound_provider THEN NEW.inbound_provider ELSE NEW.inbound_provider_kind END,
		outbound_provider_kind = CASE WHEN NEW.outbound_provider IS NOT OLD.outbound_provider THEN NEW.outbound_provider ELSE NEW.outbound_provider_kind END WHERE id = NEW.id;
END;
