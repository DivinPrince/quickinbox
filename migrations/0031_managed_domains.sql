ALTER TABLE domains ADD COLUMN inbound_provider TEXT CHECK (inbound_provider IN ('resend', 'cloudflare'));
ALTER TABLE domains ADD COLUMN outbound_provider TEXT CHECK (outbound_provider IN ('resend', 'cloudflare'));
ALTER TABLE domains ADD COLUMN inbound_ref TEXT;
ALTER TABLE domains ADD COLUMN outbound_ref TEXT;
ALTER TABLE domains ADD COLUMN disconnected_at TEXT;
ALTER TABLE domains ADD COLUMN routing_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE domains ADD COLUMN outbound_active INTEGER NOT NULL DEFAULT 0;

CREATE TABLE domain_approvals (
	id TEXT PRIMARY KEY,
	domain_id TEXT NOT NULL REFERENCES domains(id),
	admin_id TEXT NOT NULL,
	plan TEXT NOT NULL,
	fingerprint TEXT NOT NULL,
	expires_at INTEGER NOT NULL,
	state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running', 'applied', 'failed', 'uncertain')),
	approved_at TEXT
);
CREATE UNIQUE INDEX idx_domain_running_approval ON domain_approvals(domain_id) WHERE state = 'running';

CREATE TRIGGER domain_address_insert AFTER INSERT ON addresses BEGIN
	UPDATE domains SET routing_revision = routing_revision + 1 WHERE id = NEW.domain_id;
END;
CREATE TRIGGER domain_address_delete AFTER DELETE ON addresses BEGIN
	UPDATE domains SET routing_revision = routing_revision + 1 WHERE id = OLD.domain_id;
END;
CREATE TRIGGER domain_catchall_update AFTER UPDATE OF catchall_user_id ON domains
	WHEN OLD.catchall_user_id IS NOT NEW.catchall_user_id BEGIN
	UPDATE domains SET routing_revision = routing_revision + 1 WHERE id = NEW.id;
END;

ALTER TABLE emails ADD COLUMN transport TEXT CHECK (transport IN ('resend', 'cloudflare'));
ALTER TABLE emails ADD COLUMN inbound_delivery_key TEXT;
CREATE UNIQUE INDEX idx_inbound_delivery_key ON emails(inbound_delivery_key);

ALTER TABLE webhook_events ADD COLUMN lease TEXT;
ALTER TABLE webhook_events ADD COLUMN lease_expires_at INTEGER;
