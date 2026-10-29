/**
 * Who may change what on a conversation. Pure so a spec can pin it; the
 * service loads the conversation and member row and passes them in.
 */

/** The only roles a ConversationMember row may hold (the column is a String). */
export const CONVERSATION_MEMBER_ROLES = ['ADMIN', 'MEMBER'] as const;
export type ConversationMemberRole = (typeof CONVERSATION_MEMBER_ROLES)[number];

export function isConversationMemberRole(role: unknown): role is ConversationMemberRole {
  return typeof role === 'string' && (CONVERSATION_MEMBER_ROLES as readonly string[]).includes(role);
}

/**
 * Why the caller may not rename / re-photo this conversation, or null if they
 * may.
 *
 * A direct chat has no name of its own — the UI shows the other person — so
 * it is never renamed. A group's name and picture are what every member sees,
 * so only its admins change them. SUPER_ADMIN counts as an admin of any group
 * they are in, the same override addMember/removeMember/setMemberRole apply.
 */
export function conversationEditRefusal(input: {
  conversationType: string;
  memberRole: string | null | undefined;
  userRole: string | null | undefined;
}): string | null {
  if (input.conversationType !== 'GROUP') {
    return 'A direct chat cannot be renamed or given a picture.';
  }
  if (input.memberRole === 'ADMIN' || input.userRole === 'SUPER_ADMIN') return null;
  return 'Only a group admin can change the group name or picture.';
}
