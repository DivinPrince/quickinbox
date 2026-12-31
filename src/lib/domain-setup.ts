import type { EmailProviderKind } from '$lib/types';

export type Direction = 'inbound' | 'outbound';
export type SetupState = 'done' | 'permission' | 'manual' | 'dns' | 'conflict' | 'unavailable';
export type DnsRecord = { type: 'MX' | 'TXT' | 'CNAME'; name: string; value: string; priority: number | null; ttl: string | number | null };
export type SetupStep = {
	provider: EmailProviderKind;
	state: SetupState;
	reason: string;
	url: string;
	records: DnsRecord[];
	current: string[];
	proposed: string[];
	reference: string | null;
};

export type SetupAction = 'resend-create' | 'resend-enable' | 'resend-verify' | 'nightmail-create' | 'nightmail-verify' | 'nightmail-receive' | 'cf-enable' | 'add-dns'
	| 'activate-outbound' | 'activate-outbound-manual' | 'switch-inbound' | 'switch-outbound' | 'adopt-legacy' | 'disconnect' | 'reconnect';

export type SetupOperation = {
	action: SetupAction;
	direction?: Direction;
	provider?: EmailProviderKind;
	account?: string;
	zone?: string;
	resource?: string;
	worker?: string;
	previousProvider?: EmailProviderKind;
	pinOutbound?: EmailProviderKind;
	verified?: boolean;
	capabilities?: { sending?: 'enabled' | 'disabled'; receiving?: 'enabled' | 'disabled' };
	receiving?: { host: string | null; enable: boolean };
	records?: DnsRecord[];
	current: string[];
	proposed: string[];
};

export type SetupInspection = {
	name: string;
	inbound: SetupStep;
	outbound: SetupStep;
	authority: { name: string; host: string; servers: string[]; url: string } | null;
	operations: SetupOperation[];
};
