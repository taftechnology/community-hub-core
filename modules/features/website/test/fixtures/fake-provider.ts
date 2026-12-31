import type { ProviderAnswer, ProviderState, WebsiteProvider } from "../../domain/provider.js";

/** A provider in memory. */
export class FakeProvider implements WebsiteProvider {
  readonly sites = new Map<string, ProviderState>();
  readonly asked: { communityId: string; siteId: string }[] = [];
  down = false;
  /** Runs inside a call, before it answers. */
  during: (() => Promise<void>) | null = null;

  async read(input: {
    communityId: string;
    siteId: string;
  }): Promise<ProviderAnswer<ProviderState | null>> {
    this.asked.push({ ...input });
    const value = this.sites.get(input.siteId) ?? null;
    await this.during?.();
    return this.down ? { ok: false, errorCode: "NETWORK_ERROR" } : { ok: true, value };
  }
}
