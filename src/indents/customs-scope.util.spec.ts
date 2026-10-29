import { customsApplicable } from './customs-scope.util';

describe('customsApplicable', () => {
  it('a whole indent in transit', () => {
    expect(customsApplicable('IN_TRANSIT', [])).toBe(true);
  });
  it('one vendor at customs while another has not shipped or has delivered', () => {
    expect(customsApplicable('ORDERED', [null, 'CUSTOMS'])).toBe(true);
    expect(customsApplicable('PARTIALLY_RECEIVED', ['REACHED', 'IN_TRANSIT'])).toBe(true);
  });
  it('nothing moving, or the wrong stage altogether', () => {
    expect(customsApplicable('ORDERED', [null, null])).toBe(false);
    expect(customsApplicable('PARTIALLY_RECEIVED', ['REACHED'])).toBe(false);
    expect(customsApplicable('AWAITING_PAYMENT', ['CUSTOMS'])).toBe(false);
  });
});
