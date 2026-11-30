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
    // Logged without the address: enough to see in the host's logs whether mail goes out.
    try {
      const result = await this.binding.send({
        from: { name: "Apunte", email: this.from },
        to: m.to,
        subject: m.subject,
        text: m.text,
        ...(m.html ? { html: m.html } : {}),
      });
      console.log(`mail sent: "${m.subject}" ${JSON.stringify(result ?? null)}`);
    } catch (error) {
      console.error(
        `mail failed: "${m.subject}": ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      );
      throw error;
    }
  }
}
