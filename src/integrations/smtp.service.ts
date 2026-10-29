import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import { sendViaBrevo } from './brevo-transport';

export interface SendMailOptions {
  to: string;
  subject: string;
  html: string;
}

/**
 * Outbound mail, over whichever route the environment actually allows.
 *
 * Two transports, chosen by which variables are set:
 *
 *   BREVO_API_KEY set  -> Brevo's transactional API over HTTPS (port 443)
 *   otherwise          -> Gmail SMTP via nodemailer (ports 465/587)
 *
 * The HTTPS route exists because of where this runs, not because of a
 * preference. Railway blocks outbound SMTP (25/465/587/2525) on Free, Trial
 * and Hobby plans — it is a network-level block, so no credential fixes it and
 * nodemailer never gets as far as authenticating. Password reset was dead in
 * production for exactly this reason, and silently, because forgotPassword
 * swallows send failures so the form cannot be used to enumerate accounts.
 * Brevo's API is a plain HTTPS POST, which that block does not touch.
 *
 * Gmail stays as the fallback so local development keeps working with nothing
 * configured beyond what it already has, and so a host that does allow SMTP
 * needs no Brevo account.
 */
@Injectable()
export class SmtpService {
  private readonly logger = new Logger(SmtpService.name);

  async sendMail(opts: SendMailOptions): Promise<void> {
    const brevoKey = process.env.BREVO_API_KEY?.trim();
    if (brevoKey) {
      await this.sendViaBrevo(brevoKey, opts);
      return;
    }
    await this.sendViaGmail(opts);
  }

  /**
   * Brevo transactional API. The sender address must be one Brevo has verified
   * on the account, otherwise it answers 400 — a verified single sender is
   * enough, no DNS records required. The HTTP call itself lives in
   * brevo-transport.ts so it can be unit-tested without loading NestJS.
   */
  private async sendViaBrevo(apiKey: string, opts: SendMailOptions): Promise<void> {
    const sender = (process.env.BREVO_SENDER_EMAIL || process.env.VAULT_RESET_EMAIL || '').trim();
    if (!sender) {
      throw new BadRequestException('Email service is not configured. Contact your administrator.');
    }
    await sendViaBrevo(apiKey, sender, opts);
    this.logger.log(`Mail sent to ${opts.to} via Brevo: ${opts.subject}`);
  }

  /** Gmail over SMTP. Will not work on a host that blocks outbound SMTP. */
  private async sendViaGmail(opts: SendMailOptions): Promise<void> {
    const senderEmail = process.env.VAULT_RESET_EMAIL;
    const senderPassword = process.env.VAULT_RESET_EMAIL_PASSWORD;

    if (!senderEmail || !senderPassword) {
      throw new BadRequestException('Email service is not configured. Contact your administrator.');
    }

    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: senderEmail, pass: senderPassword },
    });

    await transporter.sendMail({
      from: `"Lab Management Vault" <${senderEmail}>`,
      to: opts.to,
      subject: opts.subject,
      html: opts.html,
    });

    this.logger.log(`Mail sent to ${opts.to} via Gmail SMTP: ${opts.subject}`);
  }
}
