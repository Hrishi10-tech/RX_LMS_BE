import { Module } from '@nestjs/common';
import { QuotationService } from './quotation.service';
import { QuotationsController } from './quotations.controller';

@Module({
  controllers: [QuotationsController],
  providers: [QuotationService],
  exports: [QuotationService],
})
export class QuotationsModule {}
