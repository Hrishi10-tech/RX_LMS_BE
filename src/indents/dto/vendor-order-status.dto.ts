import { IsIn } from 'class-validator';

/**
 * Body for PATCH /indents/:id/vendor-orders/:orderId/status — advance a single
 * vendor order along its fulfilment lifecycle. Whitelisted to the exact set the
 * service transitions through; anything else used to fall through to a
 * service-layer guard, so validating here rejects a bad status at the edge.
 */
export class UpdateVendorOrderStatusDto {
  @IsIn(['AWAITING_PAYMENT', 'PAID', 'ORDERED', 'IN_TRANSIT', 'RECEIVED', 'CANCELLED'], {
    message:
      'status must be one of AWAITING_PAYMENT, PAID, ORDERED, IN_TRANSIT, RECEIVED, CANCELLED',
  })
  status!: 'AWAITING_PAYMENT' | 'PAID' | 'ORDERED' | 'IN_TRANSIT' | 'RECEIVED' | 'CANCELLED';
}
