import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';

@Injectable()
export class RequestLoggerMiddleware implements NestMiddleware {
  private readonly logger = new Logger('HTTP');

  use(req: Request, res: Response, next: NextFunction): void {
    const { method, originalUrl } = req;
    const start = Date.now();

    res.on('finish', () => {
      const duration = Date.now() - start;
      const { statusCode } = res;
      const userId = (req as any).user?.id ?? 'anonymous';

      this.logger.log(
        `${method} ${originalUrl} ${statusCode} ${duration}ms - userId:${userId}`,
      );
    });

    next();
  }
}
