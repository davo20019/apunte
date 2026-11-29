export interface Mail {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send(m: Mail): Promise<void>;
}

// Keeps mail in memory. For tests and local runs only: nothing leaves the process.
export class MemoryMailer implements Mailer {
  sent: Mail[] = [];

  async send(m: Mail): Promise<void> {
    this.sent.push({ to: m.to, subject: m.subject, text: m.text });
  }
}
