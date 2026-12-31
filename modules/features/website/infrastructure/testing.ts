import type {
  AddressCheck,
  ProviderAnswer,
  ProviderRefusal,
  ProviderState,
  WebsiteProvider,
} from "../domain/provider.js";

interface FakeSite {
  communityId: string;
  siteRef: string;
  label: string;
  site: ProviderState;
  percent: number;
}

/** A provider in memory that keeps the rules the service counts on. */
export class FakeProvider implements WebsiteProvider {
  readonly sites = new Map<string, FakeSite>();
  readonly calls: string[] = [];
  readonly taken = new Set<string>();
  /** The next answer to a call, by its name. */
  readonly next = new Map<string, ProviderRefusal>();
  /** Creates the website, and loses the answer. */
  loseNextCreate = false;
  down = false;
  /** Runs inside a call, before it answers. */
  during: ((call: string) => Promise<void>) | null = null;

  async #enter(call: string): Promise<ProviderRefusal | null> {
    this.calls.push(call);
    await this.during?.(call);
    if (this.down) {
      return "unreachable";
    }
    const refusal = this.next.get(call) ?? null;
    this.next.delete(call);
    return refusal;
  }

  #no(refusal: ProviderRefusal): ProviderAnswer<never> {
    return {
      ok: false,
      refusal,
      suggestions: refusal === "address_taken" ? ["st-anne-1"] : [],
    };
  }

  #labelTaken(label: string): boolean {
    return this.taken.has(label) || [...this.sites.values()].some((site) => site.label === label);
  }

  async checkAddress({ label }: { label: string }): Promise<ProviderAnswer<AddressCheck>> {
    const refusal = await this.#enter("checkAddress");
    if (refusal !== null) {
      return this.#no(refusal);
    }
    return {
      ok: true,
      value: this.#labelTaken(label)
        ? { available: false, reason: "taken", suggestions: ["st-anne-1"] }
        : { available: true, suggestions: [] },
    };
  }

  async create(input: { communityId: string; siteRef: string; label: string }) {
    const refusal = await this.#enter("create");
    if (refusal !== null) {
      return this.#no(refusal);
    }
    const siteId = `site-${input.siteRef}`;
    const address = `https://${input.label}.example.test`;
    if (!this.sites.has(siteId)) {
      if (this.#labelTaken(input.label)) {
        return this.#no("address_taken");
      }
      this.sites.set(siteId, {
        ...input,
        percent: 0,
        site: { state: "building", address, publishedAt: null },
      });
    }
    if (this.loseNextCreate) {
      this.loseNextCreate = false;
      return this.#no("unreachable");
    }
    return { ok: true as const, value: { siteId, address } };
  }

  async read({ siteId }: { siteId: string }) {
    const refusal = await this.#enter("read");
    return refusal === null
      ? { ok: true as const, value: this.sites.get(siteId)?.site ?? null }
      : this.#no(refusal);
  }

  async progress({ siteId }: { siteId: string }) {
    const refusal = await this.#enter("progress");
    if (refusal !== null) {
      return this.#no(refusal);
    }
    const found = this.sites.get(siteId);
    return {
      ok: true as const,
      value:
        found === undefined
          ? null
          : { state: found.site.state, percent: found.percent, stage: "Building the pages" },
    };
  }

  async remove({ siteId }: { siteId: string }) {
    const refusal = await this.#enter("remove");
    if (refusal !== null) {
      return this.#no(refusal);
    }
    this.sites.delete(siteId);
    return { ok: true as const, value: null };
  }

  /** The only website of a community. */
  of(communityId: string): FakeSite {
    const found = [...this.sites.values()].filter((site) => site.communityId === communityId);
    if (found.length !== 1 || found[0] === undefined) {
      throw new Error(`expected one website, found ${String(found.length)}`);
    }
    return found[0];
  }

  become(communityId: string, site: Partial<ProviderState>): void {
    const found = this.of(communityId);
    found.site = { ...found.site, ...site };
  }

  count(call: string): number {
    return this.calls.filter((name) => name === call).length;
  }
}
