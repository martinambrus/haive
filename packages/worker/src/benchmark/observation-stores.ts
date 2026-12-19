import type { ChildLaunchConfig } from './child-protocol.js';
import type { LexicalCorpus, LexicalSnapshot } from './payloads.js';
import type { OwnerIdentity, DockerPort, ResourceJournal } from './resource-owner.js';
import type { EndpointPolicy } from './resource-guards.js';
import type { RetrievalStore, provisionRetrievalStore } from './retrieval-store.js';

/** What the observation's retrieval store is built from; prepare returns it for a unit that retrieves. */
export interface RetrievalMaterial {
  corpus: LexicalCorpus;
  settings: LexicalCorpus['settings'];
  snapshot: LexicalSnapshot;
  treeBefore: Parameters<typeof provisionRetrievalStore>[0]['treeBefore'];
  repositoryId: string;
  lspAvailable: boolean;
}

/** The private stores as the child reaches them. The urls carry the stores' own passwords, never a lease value. */
export interface ChildStores {
  databaseUrl: string;
  redisUrl: string;
  launch: Pick<ChildLaunchConfig, 'db' | 'redis'>;
  endpoints: { database: EndpointPolicy; redis: EndpointPolicy };
}

export interface ObservationStores {
  postgres: { id: string; name: string };
  provisionRetrieval(m: RetrievalMaterial): Promise<Pick<RetrievalStore, 'password' | 'storeUrl'>>;
  child: ChildStores;
  close(): Promise<void>;
}

export interface StartStoresInput {
  docker: DockerPort;
  journal: ResourceJournal;
  identity: OwnerIdentity;
  signal: AbortSignal;
}
