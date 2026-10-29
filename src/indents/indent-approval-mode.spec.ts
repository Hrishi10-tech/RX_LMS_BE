import {
  ApprovalStages,
  departmentApprovalComplete,
  managerSignatureOutstanding,
  techApprovalGate,
} from './indent-approval-mode';

/**
 * The sign-off rule, exercised as a truth table.
 *
 * The setting answers one question: is the MANAGER's signature required? The
 * department admin's is required either way, which is what most of these cases
 * pin down. Includes the one that stalled production: a department requiring a
 * manager for a requester who has none.
 */
const stages = (over: Partial<ApprovalStages> = {}): ApprovalStages => ({
  mode: 'MANAGER_OPTIONAL',
  managerStatus: 'PENDING',
  techStatus: 'PENDING',
  managerSkipped: false,
  managerBypassed: false,
  ...over,
});

describe('departmentApprovalComplete', () => {
  describe('MANAGER_OPTIONAL — the admin completes it, the manager is expected first', () => {
    it('is complete on the admin alone', () => {
      expect(departmentApprovalComplete(stages({ techStatus: 'APPROVED' }))).toBe(true);
    });

    // The rule that changed: a manager's signature endorses an indent, it does
    // not conclude it. The admin still has to sign.
    it('is NOT complete on the manager alone — it waits for the admin', () => {
      expect(departmentApprovalComplete(stages({ managerStatus: 'APPROVED' }))).toBe(false);
    });

    it('is not complete while neither has signed', () => {
      expect(departmentApprovalComplete(stages())).toBe(false);
    });

    it('is complete once the admin signs after the manager', () => {
      expect(departmentApprovalComplete(
        stages({ managerStatus: 'APPROVED', techStatus: 'APPROVED' }),
      )).toBe(true);
    });

    it('is complete on the admin alone once they have bypassed the manager', () => {
      expect(departmentApprovalComplete(
        stages({ techStatus: 'APPROVED', managerBypassed: true }),
      )).toBe(true);
    });

    it('is NOT complete on an absent manager alone', () => {
      expect(departmentApprovalComplete(stages({ managerSkipped: true }))).toBe(false);
    });

    it('is NOT complete on a bypass alone', () => {
      expect(departmentApprovalComplete(stages({ managerBypassed: true }))).toBe(false);
    });
  });

  describe('MANAGER_REQUIRED — the manager signs first, and the admin after', () => {
    const required = (over: Partial<ApprovalStages> = {}) =>
      stages({ mode: 'MANAGER_REQUIRED', ...over });

    it('is complete only once both have signed', () => {
      expect(departmentApprovalComplete(
        required({ managerStatus: 'APPROVED', techStatus: 'APPROVED' }),
      )).toBe(true);
    });

    it('is not complete on the manager alone', () => {
      expect(departmentApprovalComplete(required({ managerStatus: 'APPROVED' }))).toBe(false);
    });

    it('is not complete on the admin alone', () => {
      expect(departmentApprovalComplete(required({ techStatus: 'APPROVED' }))).toBe(false);
    });

    // The production stall: nobody manages the requester, so the signature
    // cannot arrive. The skip is the only thing that stands in for it.
    it('is complete on the admin alone when nobody manages the requester', () => {
      expect(departmentApprovalComplete(
        required({ techStatus: 'APPROVED', managerSkipped: true }),
      )).toBe(true);
    });

    it('still needs the admin even when nobody manages the requester', () => {
      expect(departmentApprovalComplete(required({ managerSkipped: true }))).toBe(false);
    });

    it('is NOT complete on an absent manager alone', () => {
      expect(departmentApprovalComplete(required({ managerSkipped: true }))).toBe(false);
    });
  });

  it('never treats a rejection as complete', () => {
    for (const mode of ['MANAGER_OPTIONAL', 'MANAGER_REQUIRED'] as const) {
      expect(departmentApprovalComplete(
        stages({ mode, managerStatus: 'REJECTED', techStatus: 'APPROVED' }),
      )).toBe(mode === 'MANAGER_OPTIONAL');
      expect(departmentApprovalComplete(
        stages({ mode, managerStatus: 'APPROVED', techStatus: 'REJECTED' }),
      )).toBe(false);
    }
  });
});

describe('techApprovalGate', () => {
  it('warns rather than blocks where the manager is optional', () => {
    const gate = techApprovalGate(stages());
    expect(gate.kind).toBe('confirm');
  });

  it('says the manager will be told, because they are', () => {
    const gate = techApprovalGate(stages());
    expect(gate.kind === 'confirm' && gate.message).toContain('manager will be told');
  });

  it('is clear about the consequence of going ahead', () => {
    const gate = techApprovalGate(stages());
    expect(gate.kind === 'confirm' && gate.message).toContain('without manager sign-off');
  });

  // The other rule that changed: required means refused, not "warned harder".
  it('BLOCKS the admin where the manager is required and has not signed', () => {
    const gate = techApprovalGate(stages({ mode: 'MANAGER_REQUIRED' }));
    expect(gate.kind).toBe('block');
    expect(gate.kind === 'block' && gate.message).toContain('requires the manager to approve first');
  });

  it('offers no way past a required manager — never a confirm', () => {
    for (const over of [{}, { managerBypassed: false }, { techStatus: 'PENDING' as const }]) {
      expect(techApprovalGate(stages({ mode: 'MANAGER_REQUIRED', ...over })).kind).not.toBe('confirm');
    }
  });

  it('lets the admin through once the manager has signed, in both modes', () => {
    for (const mode of ['MANAGER_OPTIONAL', 'MANAGER_REQUIRED'] as const) {
      expect(techApprovalGate(stages({ mode, managerStatus: 'APPROVED' })).kind).toBe('ok');
    }
  });

  it('lets the admin through when nobody manages the requester, in both modes', () => {
    for (const mode of ['MANAGER_OPTIONAL', 'MANAGER_REQUIRED'] as const) {
      expect(techApprovalGate(stages({ mode, managerSkipped: true })).kind).toBe('ok');
    }
  });

  it('stops warning once the admin has bypassed it', () => {
    expect(techApprovalGate(stages({ managerBypassed: true })).kind).toBe('ok');
  });

  it('genuinely blocks after a manager rejection, in both modes', () => {
    for (const mode of ['MANAGER_OPTIONAL', 'MANAGER_REQUIRED'] as const) {
      const gate = techApprovalGate(stages({ mode, managerStatus: 'REJECTED' }));
      expect(gate.kind).toBe('block');
      expect(gate.kind === 'block' && gate.message).toContain('turned this indent down');
    }
  });
});

describe('managerSignatureOutstanding', () => {
  it('is outstanding while the manager has not decided', () => {
    expect(managerSignatureOutstanding(stages())).toBe(true);
    expect(managerSignatureOutstanding(stages({ mode: 'MANAGER_REQUIRED' }))).toBe(true);
  });

  it('is settled once the manager has decided either way', () => {
    expect(managerSignatureOutstanding(stages({ managerStatus: 'APPROVED' }))).toBe(false);
    expect(managerSignatureOutstanding(stages({ managerStatus: 'REJECTED' }))).toBe(false);
  });

  it('is settled when nobody manages the requester', () => {
    expect(managerSignatureOutstanding(stages({ managerSkipped: true }))).toBe(false);
  });

  it('is settled once an admin has bypassed the manager', () => {
    expect(managerSignatureOutstanding(stages({ managerBypassed: true }))).toBe(false);
  });

  // Once the admin has signed in an optional department the indent has moved
  // on; asking the manager for a signature that changes nothing is noise.
  it('drops out of the queue once the admin signs, where the manager is optional', () => {
    expect(managerSignatureOutstanding(stages({ techStatus: 'APPROVED' }))).toBe(false);
  });

  // Where it is required the admin cannot have signed first, so this case only
  // arises from an older row — and the manager is still genuinely needed.
  it('stays in the queue where the manager is required, even after the admin signs', () => {
    expect(managerSignatureOutstanding(
      stages({ mode: 'MANAGER_REQUIRED', techStatus: 'APPROVED' }),
    )).toBe(true);
  });
});
