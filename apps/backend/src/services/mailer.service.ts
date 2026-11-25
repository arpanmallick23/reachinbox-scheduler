import nodemailer, { type Transporter } from 'nodemailer';
import { config } from '../config/env.js';

export interface SendMailResult {
  messageId: string;
  previewUrl: string | null;
  durationMs: number;
}

export class MailerService {
  private transporter: Transporter | null = null;

  async getTransporter(): Promise<Transporter> {
    if (this.transporter) {
      return this.transporter;
    }

    if (config.smtp.user && config.smtp.pass) {
      this.transporter = nodemailer.createTransport({
        host: config.smtp.host,
        port: config.smtp.port,
        secure: false,
        auth: {
          user: config.smtp.user,
          pass: config.smtp.pass,
        },
        connectionTimeout: 10000,
        greetingTimeout: 5000,
        socketTimeout: 15000,
      });
      return this.transporter;
    }

    // Auto-generate test account on Ethereal if credentials not provided
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    const testAccount = await nodemailer.createTestAccount();
    this.transporter = nodemailer.createTransport({
      host: testAccount.smtp.host,
      port: testAccount.smtp.port,
      secure: testAccount.smtp.secure,
      auth: {
        user: testAccount.user,
        pass: testAccount.pass,
      },
      tls: {
        rejectUnauthorized: false,
      },
      connectionTimeout: 10000,
      greetingTimeout: 5000,
      socketTimeout: 15000,
    });

    console.log(`Initialized Ethereal SMTP test account: ${testAccount.user}`);
    return this.transporter;
  }

  async sendMail(
    senderEmail: string,
    recipientEmails: string[],
    subject: string,
    body: string
  ): Promise<SendMailResult> {
    const startTime = Date.now();
    const transporter = await this.getTransporter();

    const info = await transporter.sendMail({
      from: `"${senderEmail}" <${senderEmail}>`,
      to: recipientEmails.join(', '),
      subject,
      text: body,
      html: `<p>${body.replace(/\n/g, '<br/>')}</p>`,
    });

    const previewUrl = nodemailer.getTestMessageUrl(info) || null;
    const durationMs = Date.now() - startTime;

    return {
      messageId: info.messageId,
      previewUrl,
      durationMs,
    };
  }
}

export const mailerService = new MailerService();
