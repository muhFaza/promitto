/**
 * Two stand-ins for WhatsApp, for test-scheduler-send.ts.
 *
 * FakeSocket replaces the object Baileys returns. It is what most tests use: it
 * emits the same events in the same shapes, and each send does what it is told.
 *
 * realBaileys() is the real Baileys talking to a local server that answers like
 * WhatsApp does: device lists, encryption keys, acks and receipts. It is there to
 * prove that the shapes FakeSocket copies are the ones this version of Baileys
 * produces, and that a message id and a resend really reach the wire.
 */

import makeWASocket, {
  Curve,
  decodeBinaryNode,
  encodeBigEndian,
  initAuthCreds,
  signedKeyPair,
  type BinaryNode,
} from '@whiskeysockets/baileys';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';

export type Sent = { jid: string; text: string; id: string };

const DELIVERY = { accepted: 2, delivered: 3, read: 4 } as const;

export class FakeSocket {
  ev = new EventEmitter();
  ws = Object.assign(new EventEmitter(), { isOpen: true });
  user: { id: string };
  sent: Sent[] = [];
  closed = false;
  closingMs = 5;
  /** What a send does once the message is out. Settles, throws or hangs. */
  onSend: (sent: Sent) => unknown = () => undefined;
  /** What this account knows about LIDs: lid → phone number. */
  lids = new Map<string, string>();
  /** The devices of anyone we send to. 0 is their phone. */
  devices = [0, 3];
  signalRepository = {
    lidMapping: {
      getPNForLID: async (lid: string) => this.lids.get(lid) ?? null,
      close: () => this.lids.clear(),
    },
    validateSession: async () => ({ exists: true }),
  };

  constructor(
    public config: any,
    account = '628999000111',
  ) {
    this.user = { id: `${account}:7@s.whatsapp.net` };
  }

  async getUSyncDevices([jid]: string[]) {
    const [user, server] = jid!.split('@');
    return this.devices.map((device) => ({
      user,
      device,
      jid: `${user}${device ? `:${device}` : ''}@${server}`,
    }));
  }

  async assertSessions(): Promise<boolean> {
    return false;
  }

  async sendMessage(jid: string, content: { text: string }, opts: { messageId: string }) {
    if (this.closed) throw new Error('Connection Closed');
    const sent = { jid, text: content.text, id: opts.messageId };
    this.sent.push(sent);
    await this.onSend(sent);
  }

  /** Connected, and WhatsApp has handed over everything it kept for us. */
  open(caughtUp = true): void {
    this.ev.emit('creds.update', {});
    this.ev.emit('connection.update', { connection: 'open' });
    if (caughtUp) this.catchUp();
  }

  catchUp(): void {
    this.ev.emit('connection.update', { receivedPendingNotifications: true });
  }

  /**
   * Closes it, or does nothing if it is closing already, like Baileys. That takes a
   * while: on a dead link the other side never agrees, and Baileys waits 30s for it.
   */
  async end(error?: unknown): Promise<void> {
    if (this.closed) return;
    this.startClosing();
    await new Promise((resolve) => setTimeout(resolve, this.closingMs));
    this.finishClosing(error);
  }

  /** Nothing can be written any more, but Baileys has yet to say that it closed. */
  startClosing(): void {
    this.closed = true;
    this.ws.isOpen = false;
  }

  finishClosing(error?: unknown): void {
    this.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error } });
  }

  /** Resolves before the connection is closed, and throws when there is none. */
  async logout(): Promise<void> {
    if (this.closed) throw new Error('Connection Closed');
    void this.end();
  }

  /** The server's answer to a message, with an error code if it is turned down. */
  ack(id: string, error?: string, from = '628111222333@s.whatsapp.net'): void {
    const attrs = { class: 'message', id, from, ...(error ? { error } : {}) };
    this.ws.emit('CB:ack,class:message', { tag: 'ack', attrs });
  }

  receipt(id: string, status: keyof typeof DELIVERY, fromMe = true): void {
    const key = { remoteJid: '628111222333@s.whatsapp.net', fromMe, id };
    this.ev.emit('messages.update', [{ key, update: { status: DELIVERY[status] } }]);
  }
}

// ---- the real Baileys ----

const ME = '628999000111';
const ME_LID = '99900011122233';
/** What everybody else is called, one LID for all. */
export const THEIR_LID = '55566677788@lid';

/** Credentials of a paired device, as far as sending needs them. */
export function pairedCreds() {
  return {
    ...initAuthCreds(),
    me: { id: `${ME}:7@s.whatsapp.net`, lid: `${ME_LID}:7@lid`, name: 'Test' },
    account: {
      details: randomBytes(32),
      accountSignatureKey: randomBytes(32),
      accountSignature: randomBytes(64),
      deviceSignature: randomBytes(64),
    },
  };
}

export type FakeServer = {
  /** Message stanzas that reached the server. */
  messages: BinaryNode[];
  /** While true the server doesn't answer when asked for device lists. */
  silent: boolean;
  /** How many questions that left open. */
  unanswered: () => number;
  /** Answer what was asked during the silence, on the connection that asked. */
  answerLate: () => void;
  /** Numbers that no device list is given for. */
  unknown: Set<string>;
  /** Devices whose keys are refused, by the LID that Baileys asks for them with. */
  keyless: Set<string>;
  /** Until this settles Baileys isn't told that what it wrote has left the machine,
   *  which is what it waits for before it reports a message as sent. */
  written: Promise<void>;
  connect: (config: any) => any;
  /** Put a stanza into a client (the latest one) the way a frame would. */
  deliver: (node: BinaryNode, to?: any) => void;
  close: () => void;
};

export async function realBaileys(): Promise<FakeServer> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => wss.once('listening', resolve));
  const { port } = wss.address() as AddressInfo;
  let client: any = null;
  const unanswered: Array<{ node: BinaryNode; from: any }> = [];

  const server: FakeServer = {
    messages: [],
    silent: false,
    unanswered: () => unanswered.length,
    answerLate: () => {
      for (const { node, from } of unanswered.splice(0)) answerQuery(node, from);
    },
    unknown: new Set(),
    keyless: new Set(),
    written: Promise.resolve(),
    connect: (config) => {
      const made: any = makeWASocket({
        ...config,
        waWebSocketUrl: `ws://127.0.0.1:${port}`,
        // The login below never finishes. This is how long Baileys lets it try.
        connectTimeoutMs: 600_000,
      });
      client = made;
      // The login itself needs WhatsApp's own certificate, so it is skipped.
      made.ws.once('open', () => {
        const { socket } = made.ws;
        const send = socket.send.bind(socket);
        socket.send = (data: Uint8Array, done?: (err?: Error) => void) =>
          send(data, (err?: Error) => void server.written.then(() => done?.(err)));
        made.ev.emit('connection.update', { connection: 'open' });
        made.ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [] });
      });
      return made;
    },
    // The same names socket.js gives a frame (onMessageReceived).
    deliver: (node, to = client) => {
      to.ws.emit(`TAG:${node.attrs.id}`, node);
      for (const [key, value] of Object.entries(node.attrs)) {
        to.ws.emit(`CB:${node.tag},${key}:${value}`, node);
      }
      to.ws.emit(`CB:${node.tag}`, node);
    },
    close: () => {
      for (const c of wss.clients) c.terminate();
      wss.close();
    },
  };

  const answerQuery = (node: BinaryNode, from: any) => {
    const reply = (content: BinaryNode[]) => {
      const attrs = { id: node.attrs.id!, type: 'result', from: 's.whatsapp.net' };
      server.deliver({ tag: 'iq', attrs, content }, from);
    };
    const [body] = (node.content ?? []) as BinaryNode[];
    const users = (n: BinaryNode, tag: string) =>
      ((n.content as BinaryNode[]).find((c) => c.tag === tag)!.content as BinaryNode[]).map(
        (u) => u.attrs.jid!,
      );
    if (node.attrs.xmlns === 'usync') {
      reply([deviceLists(users(body!, 'list'), server.unknown)]);
    } else if (node.attrs.xmlns === 'encrypt') {
      reply([keyBundles((body!.content as BinaryNode[]).map((u) => u.attrs.jid!), server.keyless)]);
    } else {
      reply([]);
    }
  };

  wss.on('connection', (conn: any) => {
    const from = client;
    let bytes = Buffer.alloc(0);
    let started = false;
    conn.on('message', async (data: Buffer) => {
      bytes = Buffer.concat([bytes, data]);
      if (!started) bytes = bytes.subarray(4); // "WA" and the protocol version
      while (bytes.length >= 3 && bytes.length >= 3 + bytes.readUIntBE(0, 3)) {
        const frame = bytes.subarray(3, 3 + bytes.readUIntBE(0, 3));
        bytes = bytes.subarray(3 + frame.length);
        const hello = !started;
        started = true;
        if (hello) continue; // the login we skip
        const node = await decodeBinaryNode(frame);
        if (node.tag === 'message') server.messages.push(node);
        else if (node.tag !== 'iq') continue;
        else if (server.silent) unanswered.push({ node, from });
        else answerQuery(node, from);
      }
    });
  });

  return server;
}

/** Every account has a phone (device 0) and one linked computer. */
function deviceLists(jids: string[], unknown: Set<string>): BinaryNode {
  return {
    tag: 'usync',
    attrs: {},
    content: [
      {
        tag: 'list',
        attrs: {},
        content: jids.map((jid) => ({
          tag: 'user',
          attrs: { jid },
          content: unknown.has(jid) ? [] : [
            {
              tag: 'devices',
              attrs: {},
              content: [
                {
                  tag: 'device-list',
                  attrs: {},
                  content: [
                    { tag: 'device', attrs: { id: '0' } },
                    { tag: 'device', attrs: { id: '3', 'key-index': '1' } },
                  ],
                },
              ],
            },
            { tag: 'lid', attrs: { val: jid.startsWith(ME) ? `${ME_LID}@lid` : THEIR_LID } },
          ],
        })),
      },
    ],
  };
}

function keyBundles(jids: string[], keyless: Set<string>): BinaryNode {
  const node = (tag: string, content: BinaryNode[] | Uint8Array): BinaryNode => ({
    tag,
    attrs: {},
    content,
  });
  return node(
    'list',
    jids.map((jid) => {
      if (keyless.has(jid)) {
        const error = { tag: 'error', attrs: { code: '404', text: 'item-not-found' } };
        return { tag: 'user', attrs: { jid }, content: [error] };
      }
      const identity = Curve.generateKeyPair();
      const signed = signedKeyPair(identity, 1);
      return {
        tag: 'user',
        attrs: { jid },
        content: [
          node('registration', encodeBigEndian(1234)),
          node('identity', identity.public),
          node('skey', [
            node('id', encodeBigEndian(1, 3)),
            node('value', signed.keyPair.public),
            node('signature', signed.signature),
          ]),
          node('key', [
            node('id', encodeBigEndian(2, 3)),
            node('value', Curve.generateKeyPair().public),
          ]),
        ],
      };
    }),
  );
}
