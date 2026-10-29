import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import {
  ALLOWED_CURRENCIES,
  CURRENCY_TO_INR,
  applyLiveRates,
} from '../common/config/thresholds';

// Keyless, no-signup feed (Open Exchange Rates' free endpoint). Base INR means
// `rates[CODE]` = units of CODE per 1 INR; we invert to INR-per-unit (what the
// app's conversion table holds). ECB-style providers (frankfurter) were ruled
// out because they don't publish AED, which the indent UI allows.
const FX_PROVIDER = 'open.er-api.com';
const FX_URL = 'https://open.er-api.com/v6/latest/INR';
const FETCH_TIMEOUT_MS = 8000;

export interface FxStatus {
  base: string;
  rates: Record<string, number>;
  /** 'live' once a feed has been applied; 'static' until then. */
  source: 'live' | 'static';
  /** When we last successfully applied a live feed. */
  lastUpdated: string | null;
  /** The provider's own "rates as of" timestamp, when supplied. */
  providerTimestamp: string | null;
  /** Currencies the conversion table covers. */
  currencies: string[];
  /** Consecutive failed refresh attempts since the last success. */
  failures: number;
}

@Injectable()
export class FxService implements OnModuleInit {
  private readonly logger = new Logger(FxService.name);
  private source: 'live' | 'static' = 'static';
  private lastUpdated: Date | null = null;
  private providerTimestamp: Date | null = null;
  private failures = 0;

  constructor(private readonly prisma: PrismaService) {}

  // On boot: rehydrate from the most recent DB snapshot so a restart doesn't
  // revert to the static baseline while the first fetch is in flight (and so an
  // upstream outage that spans a restart still serves last-known-good rates).
  // Then kick off a fresh fetch WITHOUT blocking app startup.
  async onModuleInit(): Promise<void> {
    try {
      const latest = await this.prisma.fxRateSnapshot.findFirst({
        orderBy: { fetchedAt: 'desc' },
      });
      if (latest && latest.rates && typeof latest.rates === 'object') {
        const applied = applyLiveRates(latest.rates as Record<string, number>);
        if (applied.length > 0) {
          this.source = 'live';
          this.lastUpdated = latest.fetchedAt;
          this.providerTimestamp = latest.providerTimestamp ?? null;
          this.logger.log(
            `Rehydrated ${applied.length} FX rates from snapshot ${latest.fetchedAt.toISOString()} (${latest.source}).`,
          );
        }
      }
    } catch (e: any) {
      this.logger.warn(`FX snapshot rehydrate failed (using static baseline): ${e?.message}`);
    }
    // Fire-and-forget — never delay boot on a network call.
    void this.refresh();
  }

  // Daily refresh. The feed (ECB-derived) updates about once per working day,
  // so a single daily pull is plenty; the cron name lets ops trigger it
  // manually via SchedulerRegistry if ever needed.
  @Cron(CronExpression.EVERY_DAY_AT_6AM, { name: 'fx-rate-refresh' })
  async scheduledRefresh(): Promise<void> {
    await this.refresh();
  }

  /**
   * Fetch live rates, sanity-apply them to the in-memory table, and persist a
   * snapshot. Failures are swallowed (logged) — the previously applied rates
   * (live or static) stay in force, so conversion always has a valid table.
   * Returns the resulting status.
   */
  async refresh(): Promise<FxStatus> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      let json: any;
      try {
        const res = await fetch(FX_URL, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        json = await res.json();
      } finally {
        clearTimeout(timer);
      }

      if (json?.result !== 'success' || !json?.rates) {
        throw new Error(`unexpected payload (result=${json?.result})`);
      }

      // Invert base-INR rates → INR per unit, for the allowed set only.
      const inrPerUnit: Record<string, number> = {};
      for (const code of ALLOWED_CURRENCIES) {
        if (code === 'INR') continue;
        const perInr = Number(json.rates[code]);
        if (Number.isFinite(perInr) && perInr > 0) {
          inrPerUnit[code] = 1 / perInr;
        }
      }

      const applied = applyLiveRates(inrPerUnit);
      if (applied.length === 0) {
        throw new Error('no rates passed the sanity guard');
      }

      this.source = 'live';
      this.lastUpdated = new Date();
      this.providerTimestamp = json.time_last_update_unix
        ? new Date(json.time_last_update_unix * 1000)
        : null;
      this.failures = 0;

      // Persist the applied snapshot (audit trail + restart resilience).
      const persisted: Record<string, number> = { INR: 1 };
      for (const code of applied) persisted[code] = CURRENCY_TO_INR[code];
      try {
        await this.prisma.fxRateSnapshot.create({
          data: {
            base: 'INR',
            rates: persisted,
            source: FX_PROVIDER,
            providerTimestamp: this.providerTimestamp,
          },
        });
      } catch (e: any) {
        this.logger.warn(`FX snapshot persist failed (rates applied in-memory): ${e?.message}`);
      }

      this.logger.log(
        `FX rates refreshed from ${FX_PROVIDER}: ${applied.map((c) => `${c}=${CURRENCY_TO_INR[c].toFixed(2)}`).join(', ')}`,
      );
    } catch (e: any) {
      this.failures += 1;
      this.logger.warn(
        `FX refresh failed (#${this.failures}); keeping ${this.source} rates: ${e?.message}`,
      );
    }
    return this.getStatus();
  }

  getStatus(): FxStatus {
    return {
      base: 'INR',
      rates: { ...CURRENCY_TO_INR },
      source: this.source,
      lastUpdated: this.lastUpdated ? this.lastUpdated.toISOString() : null,
      providerTimestamp: this.providerTimestamp ? this.providerTimestamp.toISOString() : null,
      currencies: ALLOWED_CURRENCIES,
      failures: this.failures,
    };
  }
}
