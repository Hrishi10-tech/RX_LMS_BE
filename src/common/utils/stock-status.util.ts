import { LOW_STOCK_THRESHOLD } from '../config/thresholds';

export type StockStatus = 'OUT_OF_STOCK' | 'LOW_STOCK' | 'AVAILABLE';

export function computeStockStatus(stock: number): StockStatus {
  if (stock === 0) return 'OUT_OF_STOCK';
  if (stock > 0 && stock < LOW_STOCK_THRESHOLD) return 'LOW_STOCK';
  return 'AVAILABLE';
}
