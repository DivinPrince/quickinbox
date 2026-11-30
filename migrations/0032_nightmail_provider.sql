ALTER TABLE domains ADD COLUMN inbound_provider_kind TEXT CHECK (inbound_provider_kind IN ('resend', 'cloudflare', 'nightmail'));
ALTER TABLE domains ADD COLUMN outbound_provider_kind TEXT CHECK (outbound_provider_kind IN ('resend', 'cloudflare', 'nightmail'));
UPDATE domains SET inbound_provider_kind = inbound_provider, outbound_provider_kind = outbound_provider;
ALTER TABLE emails ADD COLUMN transport_kind TEXT CHECK (transport_kind IN ('resend', 'cloudflare', 'nightmail'));
