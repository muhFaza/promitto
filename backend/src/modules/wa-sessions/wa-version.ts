export type WaVersion = [number, number, number];

export type WaVersionLookup = {
  version: WaVersion;
  // Baileys sets this to false when the lookup failed and `version` is only its
  // own bundled default.
  isLatest: boolean;
  error?: unknown;
};

type Log = {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
};

/**
 * The WhatsApp Web version to connect with, looked up once and kept until
 * WhatsApp refuses it.
 *
 * WhatsApp retires old versions by closing every connect with a 405. Caching the
 * lookup for the life of the process meant one that stayed up long enough could
 * never connect again: the Dec 2026 incident was three weeks of 405s that a
 * restart fixed in seconds.
 */
export class WaVersionCache {
  private cached: WaVersion | null = null;
  private rejected = false;
  private inFlight: Promise<WaVersion | null> | null = null;

  constructor(
    private readonly lookup: () => Promise<WaVersionLookup>,
    private readonly log: Log,
  ) {}

  /** Null means "let Baileys use its bundled default". Never rejects. */
  async get(): Promise<WaVersion | null> {
    if (this.cached && !this.rejected) return this.cached;
    this.inFlight ??= this.refresh().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /**
   * Call when WhatsApp refused a connection made with `used`. The next get()
   * looks the version up again. A refusal of any other version is ignored: with
   * several sessions, a late 405 for the old version must not discard the one
   * another session has already refreshed.
   */
  reject(used: WaVersion | null): void {
    if (!this.cached || !used || !sameVersion(this.cached, used)) return;
    this.rejected = true;
  }

  // A failed lookup is never cached, or the bundled default would stick for the
  // life of the process. A lookup that returns the refused version again leaves
  // it marked refused, so the next connect asks again.
  private async refresh(): Promise<WaVersion | null> {
    try {
      const r = await this.lookup();
      if (!r.isLatest) throw r.error ?? new Error('version lookup returned no version');
      this.log.info({ version: r.version, previous: this.cached }, 'fetched latest WA web version');
      this.rejected = this.rejected && this.cached !== null && sameVersion(this.cached, r.version);
      this.cached = r.version;
      return this.cached;
    } catch (err) {
      this.log.warn({ err }, 'WA web version lookup failed, using the Baileys default');
      return null;
    }
  }
}

function sameVersion(a: WaVersion, b: WaVersion): boolean {
  return a.every((part, i) => part === b[i]);
}
