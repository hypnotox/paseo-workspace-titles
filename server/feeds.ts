import type {
  PaseoAgent,
  PaseoAgentUpdate,
  PaseoApi,
  PaseoWorkspace,
  PaseoWorkspaceUpdate,
} from "./paseo-types.js";

const PAGE_LIMIT = 200;

interface PageResult<Item> {
  readonly items: readonly Item[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly releaseSubscription?: () => Promise<void>;
}

interface PagedFeedAdapter<Item, Update> {
  subscribe(paseo: PaseoApi, onUpdate: (update: Update) => void): () => void;
  updateId(update: Update): string;
  itemId(item: Item): string;
  toUpsert(item: Item): Update;
  listFirst(paseo: PaseoApi): Promise<PageResult<Item>>;
  listNext(paseo: PaseoApi, cursor: string): Promise<PageResult<Item>>;
}

/**
 * Shared live-update-supersedes-snapshot paged subscription lifecycle used for
 * both Paseo's agent list and workspace list.
 */
class PagedFeed<Item, Update> {
  readonly #adapter: PagedFeedAdapter<Item, Update>;
  readonly #onUpdate: (update: Update) => void;
  #release: (() => void) | undefined;
  #starting: Promise<void> | undefined;
  #seen: Set<string> | undefined;
  #stopped = false;

  constructor(adapter: PagedFeedAdapter<Item, Update>, onUpdate: (update: Update) => void) {
    this.#adapter = adapter;
    this.#onUpdate = onUpdate;
  }

  /** Marks an entity ID as superseded during initial snapshot paging (e.g. archived via hook). */
  invalidate(id: string): void {
    this.#seen?.add(id);
  }

  start(paseo: PaseoApi): Promise<void> {
    if (this.#starting !== undefined) return this.#starting;
    if (this.#stopped || this.#release !== undefined) return Promise.resolve();
    const starting = this.#subscribe(paseo).finally(() => {
      if (this.#starting === starting) this.#starting = undefined;
    });
    this.#starting = starting;
    return starting;
  }

  async #subscribe(paseo: PaseoApi): Promise<void> {
    const seen = new Set<string>();
    this.#seen = seen;
    const unsubscribe = this.#adapter.subscribe(paseo, (update) => {
      this.invalidate(this.#adapter.updateId(update));
      this.#onUpdate(update);
    });
    this.#release = unsubscribe;
    try {
      const first = await this.#adapter.listFirst(paseo);
      const releaseSubscription = first.releaseSubscription;
      const releaseSub = () => void releaseSubscription?.().catch(() => {});
      if (this.#stopped || this.#seen !== seen) {
        releaseSub();
        return;
      }
      this.#release = () => {
        unsubscribe();
        releaseSub();
      };
      let page = first;
      while (!this.#stopped && this.#seen === seen) {
        for (const item of page.items) {
          const id = this.#adapter.itemId(item);
          if (seen.has(id)) continue;
          seen.add(id);
          this.#onUpdate(this.#adapter.toUpsert(item));
        }
        if (!page.hasMore || page.nextCursor === null) break;
        page = await this.#adapter.listNext(paseo, page.nextCursor);
      }
    } catch (error) {
      this.#release?.();
      this.#release = undefined;
      throw error;
    } finally {
      if (this.#seen === seen) this.#seen = undefined;
    }
  }

  stop(): void {
    this.#stopped = true;
    this.#seen = undefined;
    this.#release?.();
    this.#release = undefined;
  }
}

const agentFeedAdapter: PagedFeedAdapter<PaseoAgent, PaseoAgentUpdate> = {
  subscribe: (paseo, onUpdate) => paseo.agents.subscribe(onUpdate),
  updateId: (update) => (update.kind === "remove" ? update.agentId : update.agent.id),
  itemId: (agent) => agent.id,
  toUpsert: (agent) => ({ kind: "upsert", agent }),
  listFirst: async (paseo) => {
    const page = await paseo.agents.list({ subscribe: {}, page: { limit: PAGE_LIMIT } });
    return {
      items: page.entries.map((entry) => entry.agent),
      hasMore: page.pageInfo.hasMore,
      nextCursor: page.pageInfo.nextCursor,
      releaseSubscription: () => page.subscription.release(),
    };
  },
  listNext: async (paseo, cursor) => {
    const page = await paseo.agents.list({ page: { limit: PAGE_LIMIT, cursor } });
    return {
      items: page.entries.map((entry) => entry.agent),
      hasMore: page.pageInfo.hasMore,
      nextCursor: page.pageInfo.nextCursor,
    };
  },
};

const workspaceFeedAdapter: PagedFeedAdapter<PaseoWorkspace, PaseoWorkspaceUpdate> = {
  subscribe: (paseo, onUpdate) => paseo.workspaces.subscribe(onUpdate),
  updateId: (update) => (update.kind === "remove" ? update.id : update.workspace.id),
  itemId: (workspace) => workspace.id,
  toUpsert: (workspace) => ({ kind: "upsert", workspace }),
  listFirst: async (paseo) => {
    const page = await paseo.workspaces.list({ subscribe: {}, page: { limit: PAGE_LIMIT } });
    return {
      items: page.entries,
      hasMore: page.pageInfo.hasMore,
      nextCursor: page.pageInfo.nextCursor,
      releaseSubscription: () => page.subscription.release(),
    };
  },
  listNext: async (paseo, cursor) => {
    const page = await paseo.workspaces.list({ page: { limit: PAGE_LIMIT, cursor } });
    return {
      items: page.entries,
      hasMore: page.pageInfo.hasMore,
      nextCursor: page.pageInfo.nextCursor,
    };
  },
};

export interface Feed {
  invalidate(id: string): void;
  start(paseo: PaseoApi): Promise<void>;
  stop(): void;
}

export function createAgentFeed(onUpdate: (update: PaseoAgentUpdate) => void): Feed {
  return new PagedFeed(agentFeedAdapter, onUpdate);
}

export function createWorkspaceFeed(onUpdate: (update: PaseoWorkspaceUpdate) => void): Feed {
  return new PagedFeed(workspaceFeedAdapter, onUpdate);
}
