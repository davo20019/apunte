import type { Mailer } from "./mailer.js";

export interface CfEmailBinding {
  send(message: { from: string; to: string; subject: string; text: string }): Promise<unknown>;
}

export class CfMailer implements Mailer {
  constructor(
    private readonly binding: CfEmailBinding,
    private readonly from: string,
  ) {}

  async send(m: { to: string; subject: string; text: string }): Promise<void> {
    await this.binding.send({ from: this.from, to: m.to, subject: m.subject, text: m.text });
  }
}
