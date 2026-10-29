-- New status inserted between firm-quote re-approval and Finance handoff.
-- Procurement uses this stage to pick the payment method + add any banking
-- details before passing the file to Finance.
ALTER TYPE "IndentStatus" ADD VALUE 'READY_FOR_PAYMENT' BEFORE 'AWAITING_PAYMENT';

-- Procurement → Finance handoff fields. Populated when procurement
-- transitions from READY_FOR_PAYMENT to AWAITING_PAYMENT.
ALTER TABLE "Indent"
  ADD COLUMN "paymentMethod"      TEXT,
  ADD COLUMN "paymentMethodNotes" TEXT,
  ADD COLUMN "paymentHandoffById" TEXT,
  ADD COLUMN "paymentHandoffAt"   TIMESTAMP(3),
  ADD CONSTRAINT "Indent_paymentHandoffById_fkey"
    FOREIGN KEY ("paymentHandoffById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
