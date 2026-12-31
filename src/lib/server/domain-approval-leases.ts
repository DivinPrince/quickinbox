import type { D1Database } from '@cloudflare/workers-types';

export const approvalLeaseReconciliationMs = 30_000;
export const approvalClock = `CAST(unixepoch('subsec') * 1000 AS INTEGER)`;
export const activeApproval = `(state = 'running' OR state = 'uncertain' AND expires_at > ${approvalClock})`;

export async function recoverExpiredApprovals(db: D1Database, domainId?: string) {
	await db.prepare(`UPDATE domain_approvals SET state = 'uncertain', expires_at = expires_at + ?
		WHERE state = 'running' AND expires_at <= ${approvalClock}${domainId ? ' AND domain_id = ?' : ''}`)
		.bind(approvalLeaseReconciliationMs, ...(domainId ? [domainId] : [])).run();
}
