/**
 * A minimal receiver for signoff webhooks. Run it with:
 *
 *   SIGNOFF_WEBHOOK_SECRET=<the secret from signoff.config.json> pnpm tsx examples/webhook-receiver.ts
 *
 * It shows the three things a receiver has to do:
 *   1. verify the signature over the raw body, before parsing it;
 *   2. ignore an event id it has already handled (delivery is at least once);
 *   3. answer 2xx quickly, so signoff does not retry.
 */
import { createServer, type Server } from 'node:http';
import { EVENT_ID_HEADER, SIGNATURE_HEADER, verifySignature } from '../src/webhooks.js';

export interface ReceivedEvent {
  id: string;
  type: string;
  created_at: string;
  data: Record<string, unknown>;
}

export function createReceiver(secret: string, onEvent: (event: ReceivedEvent) => void): Server {
  // In a real service this is a database table with a unique key on the id.
  const handled = new Set<string>();
  return createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');

    const check = verifySignature({
      secret,
      header: req.headers[SIGNATURE_HEADER] as string,
      body,
    });
    if (!check.ok) {
      res.writeHead(401).end(check.reason);
      return;
    }
    const id = String(req.headers[EVENT_ID_HEADER]);
    if (!handled.has(id)) {
      handled.add(id);
      onEvent(JSON.parse(body) as ReceivedEvent);
    }
    res.writeHead(204).end();
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const secret = process.env.SIGNOFF_WEBHOOK_SECRET;
  if (!secret) throw new Error('Set SIGNOFF_WEBHOOK_SECRET.');
  const port = Number(process.env.PORT ?? 4800);
  createReceiver(secret, (event) => {
    console.log(`${event.created_at}  ${event.type}  ${JSON.stringify(event.data)}`);
  }).listen(port, '127.0.0.1', () => console.log(`Listening on http://127.0.0.1:${port}`));
}
