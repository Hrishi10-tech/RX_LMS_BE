import { Controller, Get } from '@nestjs/common';
import { Public } from '../common/decorators';
import { FxService } from './fx.service';

@Controller('fx')
export class FxController {
  constructor(private readonly fx: FxService) {}

  // PUBLIC on purpose — FX reference rates are not sensitive, and the frontend
  // bootstraps them before login so conversion is correct on first paint.
  @Public() // read before login so currency renders from live rates, not a stale build constant
  @Get('rates')
  getRates() {
    return this.fx.getStatus();
  }
}
