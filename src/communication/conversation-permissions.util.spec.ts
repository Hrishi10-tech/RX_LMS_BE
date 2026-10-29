import { conversationEditRefusal, isConversationMemberRole } from './conversation-permissions.util';

describe('conversationEditRefusal', () => {
  it('never allows renaming a direct chat, even for its participants', () => {
    expect(conversationEditRefusal({ conversationType: 'DIRECT', memberRole: 'ADMIN', userRole: 'SUPER_ADMIN' }))
      .toMatch(/direct chat/);
  });

  it('lets a group admin edit the group', () => {
    expect(conversationEditRefusal({ conversationType: 'GROUP', memberRole: 'ADMIN', userRole: 'USER' })).toBeNull();
  });

  it('lets a SUPER_ADMIN member edit the group, as with the other admin actions', () => {
    expect(conversationEditRefusal({ conversationType: 'GROUP', memberRole: 'MEMBER', userRole: 'SUPER_ADMIN' }))
      .toBeNull();
  });

  it('refuses a plain member', () => {
    expect(conversationEditRefusal({ conversationType: 'GROUP', memberRole: 'MEMBER', userRole: 'ADMIN' }))
      .toMatch(/group admin/);
  });
});

describe('isConversationMemberRole', () => {
  it('accepts only ADMIN and MEMBER', () => {
    expect(isConversationMemberRole('ADMIN')).toBe(true);
    expect(isConversationMemberRole('MEMBER')).toBe(true);
    for (const bad of ['OWNER', 'admin', '', null, undefined, 1]) {
      expect(isConversationMemberRole(bad)).toBe(false);
    }
  });
});
