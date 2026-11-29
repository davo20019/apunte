import type { Mail, Mailer } from "./mailer.js";

export interface CfEmailBinding {
  send(message: {
    from: { name: string; email: string };
    to: string;
    subject: string;
    text: string;
    html?: string;
  }): Promise<unknown>;
}

export class CfMailer implements Mailer {
  constructor(
    private readonly binding: CfEmailBinding,
    private readonly from: string,
  ) {}

  async send(m: Mail): Promise<void> {
    await this.binding.send({
      from: { name: "Apunte", email: this.from },
      to: m.to,
      subject: m.subject,
      text: m.text,
      ...(m.html ? { html: m.html } : {}),
    });
  }
}
