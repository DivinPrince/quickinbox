import type { D1Database } from '@cloudflare/workers-types';
import type { Domain, EmailProviderKind, MailAddress } from '$lib/types';
import { parseMailboxSignature } from '$lib/email-signature';
import type { ProviderDomain } from './email-provider';
import { domainOf, parseEmailAddresses } from './email-address';
import { chunkIds } from './d1-chunks';
import { activeApproval, recoverExpiredApprovals } from './domain-approval-leases';

type DomainRow = {
	id: string;
	name: string;
	status: string;
	region: string | null;
	sending_enabled: number;
	receiving_enabled: number;
	catchall_user_id: string | null;
	created_at: string;
	synced_at: string | null;
	inbound_provider_kind: EmailProviderKind | null;
	outbound_provider_kind: EmailProviderKind | null;
	inbound_ref: string | null;
	outbound_ref: string | null;
	disconnected_at: string | null;
	routing_revision: number;
	outbound_active: number;
	receives_mail: number;
};

export type ManagedDomain = Domain & { inbound_provider: EmailProviderKind | null; outbound_provider: EmailProviderKind | null } & Pick<DomainRow,
	'inbound_ref' | 'outbound_ref' | 'disconnected_at' | 'routing_revision' | 'outbound_active'>;

type AddressRow = {
	id: string;
	user_id: string;
	domain_id: string;
	domain_name: string;
	address: string;
	label: string | null;
	is_default: number;
	signature: string | null;
	created_at: string;
};

function mapDomain(row: DomainRow): ManagedDomain {
	return {
		id: row.id,
		name: row.name,
		status: row.status,
		region: row.region,
		sending_enabled: row.sending_enabled === 1,
		receiving_enabled: row.receiving_enabled === 1,
		catchall_user_id: row.catchall_user_id,
		created_at: row.created_at,
		synced_at: row.synced_at,
		inbound_provider: row.inbound_provider_kind ?? null,
		outbound_provider: row.outbound_provider_kind ?? null,
		inbound_ref: row.inbound_ref ?? null,
		outbound_ref: row.outbound_ref ?? null,
		disconnected_at: row.disconnected_at ?? null,
		routing_revision: row.routing_revision ?? 0,
		outbound_active: row.outbound_active ?? 0,
		receives_mail: row.receives_mail !== 0
	};
}

function mapAddress(row: AddressRow): MailAddress {
	return {
		id: row.id,
		user_id: row.user_id,
		domain_id: row.domain_id,
		domain_name: row.domain_name,
		address: row.address,
		label: row.label,
		is_default: row.is_default === 1,
		signature: row.signature,
		created_at: row.created_at
	};
}

/* -------------------------------------------------------------------------- */
/* Domains                                                                     */
/* -------------------------------------------------------------------------- */

export async function listDomains(db: D1Database, includeDisconnected = false): Promise<ManagedDomain[]> {
	const { results } = await db
		.prepare(`SELECT * FROM domains ${includeDisconnected ? '' : 'WHERE disconnected_at IS NULL'} ORDER BY created_at ASC`)
		.all<DomainRow>();
	return results.map(mapDomain);
}

export async function countDomains(db: D1Database): Promise<number> {
	const row = await db.prepare('SELECT COUNT(*) AS count FROM domains WHERE disconnected_at IS NULL').first<{ count: number }>();
	return row?.count ?? 0;
}

export async function getDomain(db: D1Database, id: string): Promise<ManagedDomain | null> {
	const row = await db.prepare('SELECT * FROM domains WHERE id = ?').bind(id).first<DomainRow>();
	return row ? mapDomain(row) : null;
}

export async function getDomainByName(db: D1Database, name: string): Promise<ManagedDomain | null> {
	const row = await db
		.prepare('SELECT * FROM domains WHERE name = ?')
		.bind(name.toLowerCase())
		.first<DomainRow>();
	return row ? mapDomain(row) : null;
}

/**
 * Connect (or refresh) a provider domain. Keyed on the provider domain id so
 * re-running is safe and picks up newly verified DNS.
 */
export async function connectLegacyDomain(db: D1Database, domain: ProviderDomain, provider: EmailProviderKind): Promise<ManagedDomain> {
	await db
		.prepare(
			`INSERT INTO domains (id, name, status, region, sending_enabled, receiving_enabled, synced_at,
			 inbound_provider_kind, outbound_provider_kind, inbound_ref, outbound_ref, outbound_active)
			 VALUES (?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, 1) ON CONFLICT DO NOTHING`
		)
		.bind(
			domain.id,
			domain.name.toLowerCase(),
			domain.status,
			domain.region ?? null,
			domain.sendingEnabled ? 1 : 0,
			domain.receivingEnabled ? 1 : 0,
			provider, provider, domain.id, domain.id
		)
		.run();

	const saved = await getDomainByName(db, domain.name);
	if (!saved || saved.id !== domain.id || saved.disconnected_at) throw new Error('Domain is already managed');
	return saved;
}

export async function addManagedDomain(db: D1Database, name: string, inbound: EmailProviderKind, outbound: EmailProviderKind) {
	const id = crypto.randomUUID();
	const { meta } = await db.prepare(`INSERT INTO domains (id, name, inbound_provider_kind, outbound_provider_kind)
		VALUES (?, ?, ?, ?) ON CONFLICT(name) DO NOTHING`).bind(id, name, inbound, outbound).run();
	return meta.changes ? getDomain(db, id) : null;
}

export async function setCatchallUser(
	db: D1Database,
	domainId: string,
	userId: string | null
): Promise<boolean> {
	await recoverExpiredApprovals(db, domainId);
	const result = await db
		.prepare(`UPDATE domains SET catchall_user_id = ? WHERE id = ? AND disconnected_at IS NULL
			AND NOT EXISTS (SELECT 1 FROM domain_approvals WHERE domain_id = domains.id AND ${activeApproval})`)
		.bind(userId, domainId)
		.run();
	return !!result.meta.changes;
}

/**
 * Turn a domain's receiving on, or off to make it send-only. Like the
 * catch-all, it waits for any pending setup approval, and it bumps the routing
 * revision so a delivery resolved against the old setting is not applied.
 */
export async function setDomainReceivesMail(
	db: D1Database,
	domainId: string,
	receivesMail: boolean
): Promise<boolean> {
	await recoverExpiredApprovals(db, domainId);
	const result = await db
		.prepare(`UPDATE domains SET receives_mail = ?, routing_revision = routing_revision + 1
			WHERE id = ? AND disconnected_at IS NULL
			AND NOT EXISTS (SELECT 1 FROM domain_approvals WHERE domain_id = domains.id AND ${activeApproval})`)
		.bind(receivesMail ? 1 : 0, domainId)
		.run();
	return !!result.meta.changes;
}

/* -------------------------------------------------------------------------- */
/* Addresses                                                                   */
/* -------------------------------------------------------------------------- */

const ADDRESS_SELECT = `SELECT a.id, a.user_id, a.domain_id, d.name AS domain_name, a.address,
	a.label, a.is_default, a.signature, a.created_at
	FROM addresses a JOIN domains d ON d.id = a.domain_id`;

export async function listAddressesForUser(
	db: D1Database,
	userId: string
): Promise<MailAddress[]> {
	const { results } = await db
		.prepare(`${ADDRESS_SELECT} WHERE a.user_id = ? ORDER BY a.is_default DESC, a.address ASC`)
		.bind(userId)
		.all<AddressRow>();
	return results.map(mapAddress);
}

export async function listAllAddresses(db: D1Database): Promise<MailAddress[]> {
	const { results } = await db
		.prepare(`${ADDRESS_SELECT} ORDER BY d.name ASC, a.address ASC`)
		.all<AddressRow>();
	return results.map(mapAddress);
}

export async function getAddressForUser(
	db: D1Database,
	userId: string,
	addressId: string
): Promise<MailAddress | null> {
	const row = await db
		.prepare(`${ADDRESS_SELECT} WHERE a.id = ? AND a.user_id = ?`)
		.bind(addressId, userId)
		.first<AddressRow>();
	return row ? mapAddress(row) : null;
}

export async function getDefaultAddress(
	db: D1Database,
	userId: string
): Promise<MailAddress | null> {
	const addresses = await listAddressesForUser(db, userId);
	return addresses[0] ?? null;
}

const LOCAL_PART = /^[a-z0-9._%+-]+$/i;

export async function createAddress(
	db: D1Database,
	input: { userId: string; domainId: string; localPart: string; label?: string | null }
): Promise<MailAddress> {
	const domain = await getDomain(db, input.domainId);
	if (!domain || domain.disconnected_at) {
		throw new Error('Domain is not connected');
	}

	const localPart = input.localPart.trim().toLowerCase().replace(/@.*$/, '');
	if (!LOCAL_PART.test(localPart)) {
		throw new Error('Use letters, numbers and . _ % + - before the @');
	}

	const address = `${localPart}@${domain.name}`;
	const existing = await db
		.prepare('SELECT id FROM addresses WHERE address = ?')
		.bind(address)
		.first<{ id: string }>();
	if (existing) {
		throw new Error(`${address} is already taken`);
	}

	const id = crypto.randomUUID();
	const isFirst = (await listAddressesForUser(db, input.userId)).length === 0;

	await db
		.prepare(
			`INSERT INTO addresses (id, user_id, domain_id, address, label, is_default)
			 SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM domains WHERE id = ? AND disconnected_at IS NULL)`
		)
		.bind(id, input.userId, domain.id, address, input.label?.trim() || null, isFirst ? 1 : 0, domain.id)
		.run();

	const created = await getAddressForUser(db, input.userId, id);
	if (!created) throw new Error('Failed to create address');
	return created;
}

export async function updateAddress(
	db: D1Database,
	userId: string,
	addressId: string,
	patch: { label?: string | null; signature?: string | null }
): Promise<MailAddress> {
	const current = await getAddressForUser(db, userId, addressId);
	if (!current) {
		throw new Error('Address not found');
	}

	const label = patch.label !== undefined ? patch.label?.trim() || null : current.label;
	let signature = current.signature;
	if (patch.signature !== undefined) {
		signature = parseMailboxSignature(patch.signature ?? '');
	}

	await db
		.prepare('UPDATE addresses SET label = ?, signature = ? WHERE id = ? AND user_id = ?')
		.bind(label, signature, addressId, userId)
		.run();

	const saved = await getAddressForUser(db, userId, addressId);
	if (!saved) throw new Error('Failed to update address');
	return saved;
}

export async function setDefaultAddress(
	db: D1Database,
	userId: string,
	addressId: string
): Promise<void> {
	await db.batch([
		db.prepare('UPDATE addresses SET is_default = 0 WHERE user_id = ?').bind(userId),
		db
			.prepare('UPDATE addresses SET is_default = 1 WHERE id = ? AND user_id = ?')
			.bind(addressId, userId)
	]);
}

export async function deleteAddress(
	db: D1Database,
	userId: string,
	addressId: string
): Promise<void> {
	await db
		.prepare('DELETE FROM addresses WHERE id = ? AND user_id = ?')
		.bind(addressId, userId)
		.run();
}

/* -------------------------------------------------------------------------- */
/* Inbound routing                                                             */
/* -------------------------------------------------------------------------- */

export type InboundRoute = {
	userId: string;
	domainId: string | null;
	/** The registered address row that claimed the message; null via catch-all. */
	addressId: string | null;
	address: string;
	viaCatchall: boolean;
};

/**
 * Resolve who an inbound message belongs to.
 *
 * The provider accepts mail for every address on a connected domain, so we try
 * an exact address match first and fall back to the domain's catch-all owner.
 */
export function legacyInboundProvider(domain: Pick<Domain, 'id' | 'name'>): EmailProviderKind {
	return domain.id.toLowerCase() === domain.name.toLowerCase() ? 'cloudflare' : 'resend';
}

/** EMAIL_PROVIDER still routes unpinned rows; set to Nightmail, each keeps the provider its id came from. */
export function legacyOutboundProvider(configured: EmailProviderKind | null, domain: Pick<Domain, 'id' | 'name'>): EmailProviderKind {
	return configured === 'nightmail' ? legacyInboundProvider(domain) : configured ?? 'resend';
}

export async function resolveInboundRecipients(db: D1Database, values: string[], provider: EmailProviderKind, configured: EmailProviderKind | null = null) {
	const addresses = parseEmailAddresses(values);
	const rows = new Map<string, DomainRow>();
	for (const group of chunkIds([...new Set(addresses.flatMap((address) => domainOf(address) ?? []))])) {
		const found = await db.prepare(`SELECT * FROM domains WHERE name IN (${group.map(() => '?').join(', ')})`).bind(...group).all<DomainRow>();
		for (const row of found.results) rows.set(row.name?.toLowerCase(), row);
	}
	const matches = new Map<string, { id: string; user_id: string; address: string; domain_id: string }>();
	for (const group of chunkIds(addresses.filter((address) => rows.has(domainOf(address) ?? '')))) {
		const found = await db.prepare(`SELECT id, user_id, address, domain_id FROM addresses WHERE address IN (${group.map(() => '?').join(', ')})`)
			.bind(...group).all<{ id: string; user_id: string; address: string; domain_id: string }>();
		for (const row of found.results) matches.set(row.address.toLowerCase(), row);
	}
	return addresses.map((address) => {
		const domain = rows.get(domainOf(address) ?? '');
		if (!domain) return { kind: 'unknown' } as const;
		// Refused before any provider or address match: nothing is stored for it.
		if (domain.receives_mail === 0) return { kind: 'send_only' } as const;
		if (domain.disconnected_at || (domain.inbound_provider_kind
			? domain.inbound_provider_kind !== provider
			: provider === 'nightmail' || provider === 'cloudflare' && legacyOutboundProvider(configured, domain) !== 'cloudflare')) return { kind: 'wrong_provider' } as const;
		const candidate = matches.get(address);
		const match = candidate?.domain_id === domain.id ? candidate : null;
		const userId = match?.user_id ?? domain.catchall_user_id;
		const route: InboundRoute | null = userId ? {
			userId, domainId: domain.id, addressId: match?.id ?? null, address, viaCatchall: !match
		} : null;
		return { kind: 'owned', route, address, domainId: domain.id, revision: domain.routing_revision } as const;
	});
}

/** Returns whether a new row was stored — false when this is a retry. */
export async function recordUnroutedEmail(
	db: D1Database,
	input: {
		providerId: string | null;
		from: string;
		to: string;
		subject: string | null;
		reason: string;
		domainId?: string | null;
		routingRevision?: number;
	}
): Promise<boolean> {
	// A retried delivery must not pile up rows or announce the same message
	// twice. `provider_id` is unique where present, so the retry is ignored and
	// the caller learns nothing was recorded.
	const result = await db
		.prepare(
			`INSERT OR IGNORE INTO unrouted_emails (id, provider_id, from_addr, to_addr, subject, reason)
			 SELECT ?, ?, ?, ?, ?, ? WHERE ? IS NULL OR EXISTS (
			 SELECT 1 FROM domains WHERE id = ? AND routing_revision = ? AND disconnected_at IS NULL)`
		)
		.bind(
			crypto.randomUUID(),
			input.providerId,
			input.from,
			input.to,
			input.subject,
			input.reason, input.domainId ?? null, input.domainId ?? null, input.routingRevision ?? null
		)
		.run();
	if (!result.meta.changes && input.domainId && !await db.prepare(`SELECT 1 FROM unrouted_emails WHERE provider_id = ?`)
		.bind(input.providerId).first()) {
		throw new Error('Receiving configuration changed during delivery; retry');
	}

	return (result.meta?.changes ?? 0) > 0;
}

export async function listUnroutedEmails(db: D1Database, limit = 50) {
	const { results } = await db
		.prepare(
			`SELECT id, provider_id, from_addr, to_addr, subject, reason, created_at
			 FROM unrouted_emails ORDER BY datetime(created_at) DESC LIMIT ?`
		)
		.bind(limit)
		.all();
	return results;
}
