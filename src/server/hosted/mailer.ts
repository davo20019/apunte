export interface Mail {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface Mailer {
  send(m: Mail): Promise<void>;
}

// Keeps mail in memory. For tests and local runs only: nothing leaves the process.
export class MemoryMailer implements Mailer {
  sent: Mail[] = [];

  async send(m: Mail): Promise<void> {
    this.sent.push({ ...m });
  }
}
