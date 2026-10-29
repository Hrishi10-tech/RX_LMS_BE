import { Module } from '@nestjs/common';
import { VendorAllocationService } from './vendor-allocation.service';
import { VendorCodesController } from './vendor-codes.controller';
import { VendorFormsController } from './vendor-forms.controller';
import { QuotationsModule } from '../quotations/quotations.module';

@Module({
  imports: [QuotationsModule],
  controllers: [VendorCodesController, VendorFormsController],
  providers: [VendorAllocationService],
  exports: [VendorAllocationService],
})
export class VendorsModule {}
