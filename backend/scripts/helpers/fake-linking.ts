/**
 * A stand-in for WhatsApp while a number is being linked: the server, and the
 * phone the code is typed into. For test-link-code.ts.
 *
 * The other side is the real Baileys. It gets the messages WhatsApp sends, in the
 * same order, and the phone does the real key exchange. So a link only comes about
 * here if the code we show is the code Baileys goes on to use, and if what is
 * stored afterwards is a complete set of credentials.
 *
 * What it can't tell is whether WhatsApp likes what we send. It is as strict as
 * others have found WhatsApp to be: see `accepts`.
 */

import makeWASocket, {
  aesDecryptCTR,
  aesDecryptGCM,
  aesEncryptCTR,
  Curve,
  decodeBinaryNode,
  derivePairingCodeKey,
  hkdf,
  hmacSign,
  proto,
  type BinaryNode,
} from '@whiskeysockets/baileys';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';

const SERVER = 's.whatsapp.net';

const children = (node: BinaryNode | undefined): BinaryNode[] =>
  Array.isArray(node?.content) ? node.content : [];
const child = (node: BinaryNode | undefined, tag: string): BinaryNode | undefined =>
  children(node).find((c) => c.tag === tag);
const bytes = (node: BinaryNode | undefined, tag: string): Buffer => {
  const content = child(node, tag)?.content;
  if (content === undefined) throw new Error(`no ${tag}`);
  return Buffer.from(content as Uint8Array);
};

/** One connection, from the moment the manager asks for it. */
export class Connection {
  /** Everything Baileys sent, except the login, which is skipped. */
  received: BinaryNode[] = [];
  sock: any;

  constructor(
    readonly config: any,
    url: string,
    private readonly wa: FakeLinking,
  ) {
    this.sock = makeWASocket({
      ...config,
      waWebSocketUrl: url,
      // The login needs WhatsApp's own certificate, so it never finishes here.
      // This is how long Baileys lets it try.
      connectTimeoutMs: 600_000,
      ...(wa.qrMs ? { qrTimeout: wa.qrMs } : {}),
    });
    this.sock.ws.once('open', () => {
      if (wa.silent) return;
      // Baileys logs in with an account and registers without one, and WhatsApp
      // answers accordingly.
      if (config.auth.creds.me) this.sock.ev.emit('connection.update', { connection: 'open' });
      else this.askToLink();
    });
  }

  get isOpen(): boolean {
    return !this.sock.ws.isClosed && !this.sock.ws.isClosing;
  }

  /** Put a node into the client under the names socket.js gives a frame. */
  deliver(node: BinaryNode): void {
    const { ws } = this.sock;
    const first = children(node)[0]?.tag ?? '';
    ws.emit(`TAG:${node.attrs.id}`, node);
    for (const [key, value] of Object.entries(node.attrs)) {
      ws.emit(`CB:${node.tag},${key}:${value},${first}`, node);
      ws.emit(`CB:${node.tag},${key}:${value}`, node);
    }
    ws.emit(`CB:${node.tag},,${first}`, node);
    ws.emit(`CB:${node.tag}`, node);
  }

  private askToLink(): void {
    const refs = Array.from({ length: this.wa.qrs }, (_, i) => ({
      tag: 'ref',
      attrs: {},
      content: Buffer.from(`ref-${i}`),
    }));
    this.deliver({
      tag: 'iq',
      attrs: { id: 'pair', type: 'set', from: SERVER },
      content: [{ tag: 'pair-device', attrs: {}, content: refs }],
    });
  }

  receive(node: BinaryNode): void {
    this.received.push(node);
    if (node.tag !== 'iq' || node.attrs.type === 'result') return;
    const request = child(node, 'link_code_companion_reg');
    const reply = (type: string, content: BinaryNode[]) =>
      this.deliver({ tag: 'iq', attrs: { id: node.attrs.id!, type, from: SERVER }, content });

    if (request?.attrs.stage !== 'companion_hello') return reply('result', []);
    if (this.wa.answer === 'nothing') return;
    const error = this.wa.answer ?? (accepts(request) ? null : 400);
    if (error) {
      return reply('error', [{ tag: 'error', attrs: { code: String(error), text: 'refused' } }]);
    }
    const ref = { tag: 'link_code_pairing_ref', attrs: {}, content: Buffer.from('ref') };
    reply('result', [
      { tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [ref] },
    ]);
    // WhatsApp also announces it, before anything has happened on the phone.
    this.notify('link_code_companion_reg', [
      { tag: 'link_code_companion_reg', attrs: {}, content: [ref] },
    ]);
  }

  notify(type: string, content: BinaryNode[] = []): void {
    const id = randomBytes(4).toString('hex');
    this.deliver({ tag: 'notification', attrs: { id, type, from: SERVER, t: '1' }, content });
  }

  /** The request for a code, as WhatsApp got it. */
  get hello(): BinaryNode | undefined {
    return this.stage('companion_hello')[0];
  }

  private stage(stage: string): BinaryNode[] {
    return this.received
      .flatMap((n) => children(n))
      .filter((n) => n.tag === 'link_code_companion_reg' && n.attrs.stage === stage);
  }

  /** WhatsApp ends the connection with an error, as it does with 515 after linking. */
  streamError(code: number): void {
    this.deliver({ tag: 'stream:error', attrs: { code: String(code) }, content: [] });
  }

  /**
   * The user types a code into WhatsApp. Resolves to the number of the new device,
   * or throws when the phone would say "Couldn't link device".
   */
  async typeOnPhone(typed: string, { restart = true } = {}): Promise<string> {
    const { hello } = this;
    if (!hello) throw new Error('WhatsApp was never asked');
    const earlier = this.stage('companion_finish').length;
    const identity = Curve.generateKeyPair();
    const ephemeral = Curve.generateKeyPair();

    const wrapped = bytes(hello, 'link_code_pairing_wrapped_companion_ephemeral_pub');
    const theirKey = await derivePairingCodeKey(typed, wrapped.subarray(0, 32));
    const theirs = aesDecryptCTR(wrapped.subarray(48, 80), theirKey, wrapped.subarray(32, 48));

    const salt = randomBytes(32);
    const iv = randomBytes(16);
    const ourKey = await derivePairingCodeKey(typed, salt);
    this.notify('link_code_companion_reg', [
      {
        tag: 'link_code_companion_reg',
        attrs: { stage: 'primary_hello' },
        content: [
          { tag: 'link_code_pairing_ref', attrs: {}, content: Buffer.from('ref') },
          { tag: 'primary_identity_pub', attrs: {}, content: identity.public },
          {
            tag: 'link_code_pairing_wrapped_primary_ephemeral_pub',
            attrs: {},
            content: Buffer.concat([salt, iv, aesEncryptCTR(ephemeral.public, ourKey, iv)]),
          },
        ],
      },
    ]);

    const finish = await this.waitFor('companion_finish', () => this.stage('companion_finish')[earlier]);
    const bundle = bytes(finish, 'link_code_pairing_wrapped_key_bundle');
    const shared = Curve.sharedKey(ephemeral.private, theirs);
    const bundleKey = hkdf(Buffer.from(shared), 32, {
      salt: bundle.subarray(0, 32),
      info: 'link_code_pairing_key_bundle_encryption_key',
    });
    // Throws when the two sides didn't use the same code.
    const keys = aesDecryptGCM(
      bundle.subarray(44),
      bundleKey,
      bundle.subarray(32, 44),
      Buffer.alloc(0),
    );
    const companion = keys.subarray(0, 32);
    const secret = hkdf(
      Buffer.concat([shared, Curve.sharedKey(identity.private, companion), keys.subarray(64)]),
      32,
      { info: 'adv_secret' },
    );

    const details = proto.ADVDeviceIdentity.encode({ rawId: 1, timestamp: 1, keyIndex: 1 }).finish();
    const signed = proto.ADVSignedDeviceIdentity.encode({
      details,
      accountSignatureKey: identity.public,
      accountSignature: Curve.sign(
        identity.private,
        Buffer.concat([Buffer.from([6, 0]), details, companion]),
      ),
    }).finish();
    const jid = hello.attrs.jid!.replace('@', ':7@');
    this.deliver({
      tag: 'iq',
      attrs: { id: 'success', type: 'set', from: SERVER },
      content: [
        {
          tag: 'pair-success',
          attrs: {},
          content: [
            {
              tag: 'device-identity',
              attrs: {},
              content: proto.ADVSignedDeviceIdentityHMAC.encode({
                details: signed,
                hmac: hmacSign(Buffer.from(signed), Buffer.from(secret)),
              }).finish(),
            },
            { tag: 'device', attrs: { jid, lid: '999:7@lid' } },
            { tag: 'platform', attrs: { name: 'android' } },
          ],
        },
      ],
    });
    await this.waitFor('our signature', () =>
      this.received.find((n) => n.attrs.id === 'success' && child(n, 'pair-device-sign')),
    );
    if (restart) this.streamError(515);
    return jid;
  }

  private async waitFor<T>(what: string, find: () => T | undefined): Promise<T> {
    for (const end = performance.now() + 60_000; performance.now() < end; ) {
      const found = find();
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`never came: ${what}`);
  }
}

/**
 * What WhatsApp turns down with a 400: a browser or system it doesn't know, in any
 * other form than "Browser (System)". See Baileys PRs #2559, #2769 and #3129.
 */
function accepts(hello: BinaryNode): boolean {
  const name = bytes(hello, 'companion_platform_display').toString();
  return /^(Chrome|Firefox|Edge|Safari|Opera) \((Mac OS|Windows|Ubuntu)\)$/.test(name);
}

export class FakeLinking {
  /** Every connection the manager asked for, oldest first. */
  connections: Connection[] = [];
  /** How many QR codes a connection gets. WhatsApp sends 6. */
  qrs = 6;
  /** How long each lasts; Baileys' own 60 and 20 seconds when 0. */
  qrMs = 0;
  /** An error code to answer the next requests with, or no answer at all. */
  answer: number | 'nothing' | null = null;
  /** Take connections but never say anything on them. */
  silent = false;
  /** The most connections that were ever open together. */
  mostAtOnce = 0;

  private constructor(
    private readonly wss: WebSocketServer,
    private readonly url: string,
  ) {}

  static async start(): Promise<FakeLinking> {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => wss.once('listening', resolve));
    const { port } = wss.address() as AddressInfo;
    const wa = new FakeLinking(wss, `ws://127.0.0.1:${port}`);
    wss.on('connection', (conn, req) => wa.follow(conn, new URL(req.url!, wa.url)));
    return wa;
  }

  /** Stands in for the manager's createSocket(). */
  connect = (config: any): any => {
    this.mostAtOnce = Math.max(this.mostAtOnce, this.connections.filter((c) => c.isOpen).length + 1);
    const connection = new Connection(config, `${this.url}/${this.connections.length}`, this);
    this.connections.push(connection);
    return connection.sock;
  };

  get last(): Connection {
    return this.connections.at(-1)!;
  }

  private follow(conn: any, url: URL): void {
    const connection = this.connections[Number(url.pathname.slice(1))]!;
    let buffer = Buffer.alloc(0);
    let started = false;
    conn.on('message', async (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      if (!started) buffer = buffer.subarray(4); // "WA" and the protocol version
      const nodes: Promise<BinaryNode>[] = [];
      while (buffer.length >= 3 && buffer.length >= 3 + buffer.readUIntBE(0, 3)) {
        const frame = buffer.subarray(3, 3 + buffer.readUIntBE(0, 3));
        buffer = buffer.subarray(3 + frame.length);
        if (started) nodes.push(decodeBinaryNode(frame));
        started = true; // the first frame is the login we skip
      }
      for (const node of nodes) connection.receive(await node);
    });
  }

  close(): void {
    for (const c of this.wss.clients) c.terminate();
    this.wss.close();
  }
}
