import type {
  ListedSite,
  ProviderAnswer,
  ProviderRefusal,
  ProviderState,
  WebsiteProvider,
} from "../../domain/provider.js";

type Site = { communityId: string; siteId: string };

/** A provider in memory. */
export class FakeProvider implements WebsiteProvider {
  readonly sites = new Map<string, ProviderState>();
  /** Which community has which website. */
  readonly owners = new Map<string, string>();
  readonly asked: Site[] = [];
  readonly labels: string[] = [];
  down = false;
  /** The next change is made, and its answer gets lost. */
  loseAnswer = false;
  refusal: ProviderRefusal | null = null;
  /** Runs inside a call, before it answers. */
  during: (() => Promise<void>) | null = null;

  async read(input: Site): Promise<ProviderAnswer<ProviderState | null>> {
    this.asked.push({ ...input });
    const value = this.sites.get(input.siteId) ?? null;
    await this.during?.();
    return this.down ? this.silent() : { ok: true, value };
  }

  list(): Promise<ProviderAnswer<ListedSite[]>> {
    const value = [...this.sites].map(([siteId, site]) => ({
      siteId,
      name: `Site ${siteId}`,
      createdAt: new Date(0),
      published: site.publishedAt !== null,
      communityId: this.owners.get(siteId) ?? null,
    }));
    return Promise.resolve(this.down ? this.silent() : { ok: true, value });
  }

  async assign(input: Site & { label: string }): Promise<ProviderAnswer<ProviderState>> {
    const site = this.sites.get(input.siteId);
    const owner = this.owners.get(input.siteId);
    if (this.down) {
      return this.silent();
    }
    if (this.refusal !== null) {
      return { ok: false, errorCode: "REFUSED", refusal: this.refusal };
    }
    if (site === undefined || (owner !== undefined && owner !== input.communityId)) {
      return { ok: false, errorCode: "SITE_ASSIGNED", refusal: "site_gone" };
    }
    this.owners.set(input.siteId, input.communityId);
    this.labels.push(input.label);
    await this.during?.();
    return this.lost() ?? { ok: true, value: site };
  }

  unassign(input: Site): Promise<ProviderAnswer<null>> {
    if (this.down) {
      return Promise.resolve(this.silent());
    }
    if (this.refusal !== null) {
      return Promise.resolve({ ok: false, errorCode: "REFUSED", refusal: this.refusal });
    }
    if (this.owners.get(input.siteId) === input.communityId) {
      this.owners.delete(input.siteId);
    }
    return Promise.resolve(this.lost() ?? { ok: true, value: null });
  }

  private silent() {
    return { ok: false as const, errorCode: "NETWORK_ERROR" };
  }

  private lost() {
    const lost = this.loseAnswer;
    this.loseAnswer = false;
    return lost ? this.silent() : null;
  }
}
