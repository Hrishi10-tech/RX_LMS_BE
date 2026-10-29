import { anyManagerCoversUser } from '../common/utils/manager-scope.util';
import { techApprovalGate, TechApprovalGate } from './indent-approval-mode';

/** The fields of an indent the tech-approval gate reads. */
export type GateIndent = {
  createdById: string;
  managerApprovalStatus: any;
  techApprovalStatus: any;
  managerApprovalSkipped: boolean;
  managerApprovalBypassedById: string | null;
  department?: { indentApprovalMode?: any } | null;
};

/**
 * Would a department admin be allowed to tech-approve this indent right now?
 *
 * ONE function, called by both the tech-approve endpoint and the indent list.
 * The list uses it to disable the Approve button, the endpoint to refuse the
 * request; if they computed it separately they would drift, and the admin
 * would see an enabled button the server rejects — which is exactly the
 * click-then-red-error the button is being disabled to prevent.
 *
 * The absent-manager escape is resolved here too, in BOTH modes: a requester
 * nobody manages has no manager stage to wait for. In a Required department
 * they would otherwise be stuck for ever; in an Optional one the admin was
 * warned "the manager has not approved yet" about a manager who does not
 * exist, and going ahead recorded a bypass of nobody (production, 26 Oct:
 * Harsha's indents — Procurement has no department — and Teja's).
 *
 * `covers` caches the "does anyone manage this requester" lookup across a
 * list, so a page of indents costs one query per distinct requester rather
 * than one per row — and only for rows that could actually be blocked.
 */
export async function resolveTechApprovalGate(
  client: any,
  indent: GateIndent,
  covers: Map<string, Promise<boolean>> = new Map(),
): Promise<TechApprovalGate> {
  const mode = indent.department?.indentApprovalMode ?? 'MANAGER_OPTIONAL';
  let skipped = indent.managerApprovalSkipped;
  if (!skipped && indent.managerApprovalStatus === 'PENDING') {
    if (!covers.has(indent.createdById)) {
      covers.set(indent.createdById, anyManagerCoversUser(client, indent.createdById));
    }
    skipped = !(await covers.get(indent.createdById));
  }
  return techApprovalGate({
    mode,
    managerStatus: indent.managerApprovalStatus,
    techStatus: indent.techApprovalStatus,
    managerSkipped: skipped,
    managerBypassed: !!indent.managerApprovalBypassedById,
  });
}
