import http from 'http';
import { AddressInfo } from 'net';
import os from 'os';
import { Logger } from 'homebridge';

const page = (body: string) => `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Kwikset sign-in</title></head>
<body>${body}</body>
</html>`;

const form = (message = '') =>
  page(`
  <h1>Enter Kwikset 2FA code</h1>
  <p>${message || 'It can take a few minutes until the code arrives on your phone.'}</p>
  <form action="/submitmfa" method="POST">
    <input name="code" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="2FA code" />
    <input type="submit" value="Submit" />
  </form>`);

const SUCCESS = page('<h1>Successfully authenticated!</h1><p>You may close this page.</p>');

const MAX_BODY = 1024;

/** The small page on which the user enters the two-factor code. It only runs while a code is needed. */
export class MfaServer {
  private server?: http.Server;
  private onCode?: (code: string) => Promise<boolean>;
  private cancel?: () => void;
  private busy = false;

  constructor(private readonly log: Logger, private readonly port: number) {}

  get url() {
    const port = (this.server?.address() as AddressInfo | null)?.port ?? this.port;
    return `http://${localAddress()}:${port}`;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.handle(req, res));
      server.once('error', reject);
      server.listen(this.port, () => {
        server.off('error', reject);
        server.on('error', (err) => this.log.warn(`Two-factor page: ${err.message}`));
        resolve();
      });
      this.server = server;
    });
  }

  /** Give each entered code to `verify`, until it returns a result. Undefined if the server is stopped. */
  waitForCode<T>(verify: (code: string) => Promise<T | undefined>): Promise<T | undefined> {
    return new Promise((resolve) => {
      this.cancel = () => resolve(undefined);
      this.onCode = async (code) => {
        const result = await verify(code);
        if (result !== undefined) {
          // let the answer reach the browser before the server is stopped
          setImmediate(() => resolve(result));
        }
        return result !== undefined;
      };
    });
  }

  stop() {
    this.cancel?.();
    this.server?.close();
    this.server = undefined;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const reply = (status: number, html: string) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
      res.end(html);
    };
    if (req.method !== 'POST') {
      reply(200, form());
      return;
    }

    let body = '';
    req.on('error', () => undefined);
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > MAX_BODY) {
        req.destroy();
      }
    });
    req.on('end', async () => {
      const code = (new URLSearchParams(body).get('code') ?? '').replace(/\s/g, '');
      if (!/^\d{4,10}$/.test(code)) {
        reply(400, form('That is not a code. Enter only the digits from the message.'));
        return;
      }
      if (this.busy || !this.onCode) {
        reply(409, form('Still busy, try again in a moment.'));
        return;
      }
      this.busy = true;
      try {
        if (await this.onCode(code)) {
          reply(200, SUCCESS);
        } else {
          reply(400, form('That code was not accepted. If you get a new code, enter that one.'));
        }
      } catch (err) {
        this.log.warn(`Could not check the two-factor code: ${(err as Error)?.message ?? err}`);
        reply(502, form('Kwikset could not be reached. Try again in a moment.'));
      } finally {
        this.busy = false;
      }
    });
  }
}

const localAddress = () => {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) {
        return address.address;
      }
    }
  }
  return 'localhost';
};
