import { storedKey } from './stored-files';

describe('storedKey', () => {
  it.each([
    ['uploads/payment-receipts/1-2-bill.pdf', 'payment-receipts/1-2-bill.pdf'],
    ['./uploads/feedback/x.png', 'feedback/x.png'],
    ['/app/uploads/vendor-forms/a.xlsx', 'vendor-forms/a.xlsx'],
    ['fixed-assets_abc/uuid.jpg', 'fixed-assets_abc/uuid.jpg'],
  ])('%s → %s', (stored, key) => expect(storedKey(stored)).toBe(key));
});
