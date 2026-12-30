// ============================================================
// Publish adapter contract.
//
// Publishing fans a draft snapshot out to one or more targets
// (D1 database, static JSON in R2, plugin Workers → IPFS, …).
// Each target implements this interface; the publish feature registry
// builds the snapshot once and orchestrates the rest.
// ============================================================

import type { Page } from '../types';

export type PagePublicationStatus = 'draft' | 'scheduled' | 'live' | 'ended' | 'invalid';

/** A published tag link, denormalized so write-only targets (R2 JSON, plugins)
 *  can emit self-contained documents without a database to join against. */
export interface PublishSnapshotTag {
  uuid: string;
  tag_id: number;
  /** The tag's own uuid; `uuid` is the link's. Null when the tag is gone. */
  tag_uuid: string | null;
  weight: number;
  slug: string | null;
  name: string | null;
}

/** A tag as the publish path hands it over: the CMS row minus its bookkeeping
 *  columns, which each target mints for itself. Targets that keep a tag
 *  catalogue (D1) store it; write-only targets get the same fields inlined on
 *  every page's tag links and can ignore this. */
export interface PublishedTag {
  id: number;
  uuid: string;
  name: string;
  slug: string;
  weight: number;
  taxonomy_slug: string | null;
  parent_tag: number | null;
  parent_uuid: string | null;
  lect: string | null;
}

/** Everything a target needs to materialize one published page. */
export interface PublishSnapshot {
  page: Page;
  tags: PublishSnapshotTag[];
  /**
   * The distinct tag rows behind `tags`, so a target that stores a catalogue
   * (D1) can upsert the tags and the links in one publish and never serve a
   * link whose id resolves to nothing. Empty when the page has no tags — or
   * when the CMS's own tags table is too old to answer for them.
   */
  tagCatalogue: PublishedTag[];
  publishedAt: string;
}

/** Minimal live-page projection the admin UI uses for publish-status badges. */
export interface LivePageSnapshot {
  uuid: string;
  /** Actual source type, never inferred from the corresponding draft. */
  page_type?: string | null;
  /** Complete source taxonomy provenance; undefined means it cannot be verified. */
  taxonomy_slugs?: string[];
  lect: string | null;
  weight: number;
  /** Schedule metadata is optional for third-party read adapters. */
  start?: string | null;
  end?: string | null;
  timezone?: string | null;
}

/** W4b R5: the external operation a write belongs to. Targets that can record
 *  it store it beside the content (D1 column, R2 metadata) and report it back
 *  through operationMarkers; plugin targets receive it as x-cms-operation-id. */
export interface PublishContext {
  /** Retry only this outstanding removal. Never allocate a fresh revision for a scheduled retry. */
  withdrawalRevision?: number;
  /** Only remove the generations captured in the originating trash transaction. */
  reservedWithdrawals?: ReadonlyMap<string, string>;
  operationId?: string;
}

export interface PublishAdapter {
  /** Stable identifier used in logs and partial-failure flash messages. */
  id: string;
  /** Plugin identity, when a removable contributor owns this destination. */
  contributorId?: string;
  /** Deployment-scoped key that binds an approval to the actual recipient. */
  approvalKey?: string;
  /** What an administrator approved this destination to receive: a page type,
   *  or the tag catalogue for null. Omitted means everything. Only content is
   *  gated; removals always go through, so nothing stays published by mistake. */
  accepts?(pageType: string | null): boolean;
  /** The destination is sent contact details (emails, phones) masked. */
  hidesContacts?: boolean;

  /** Create or replace the published copy of a page. Throw on failure. */
  publish(snapshot: PublishSnapshot, context?: PublishContext): Promise<void>;

  /** Optional: create or replace many published copies in one shot. Targets that
   *  can write in bulk (D1 by folding the whole slice into batched statements,
   *  R2 by rewriting its index once instead of once per page) implement this;
   *  the registry falls back to publish() per snapshot for targets that can't
   *  (e.g. plugin targets, which POST one page at a time). Throw on failure.
   *
   *  Snapshots are applied in the order given, and the batched form is NOT
   *  atomic across the whole slice — same as calling publish() in a loop. */
  publishMany?(snapshots: PublishSnapshot[], context?: PublishContext): Promise<void>;

  /** Remove the published copy of a page. Throw on failure. */
  unpublish(uuid: string, context?: PublishContext): Promise<void>;

  /** Optional: remove many published copies in one shot. Targets that can delete
   *  in bulk (D1 via a single batch, R2 via a multi-key delete) implement this;
   *  the registry falls back to unpublish() per uuid for targets that can't
   *  (e.g. plugin targets). Throw on failure. */
  unpublishMany?(uuids: string[], context?: PublishContext): Promise<void>;

  /** Optional: create or replace the published copy of one or more tags, so a
   *  rename or a re-grouping reaches readers without republishing every page
   *  that uses the tag. Called with a single tag on admin edits and with a
   *  batch by the resync action; targets that keep no catalogue omit it.
   *  Throw on failure. */
  publishTags?(tags: PublishedTag[], context?: PublishContext): Promise<void>;

  /** Optional: drop a deleted tag from published content — its links, and the
   *  catalogue row for targets that keep one. `tagId` is the id in the drafts,
   *  so it finds nothing in a target that has ids of its own; null when a retry
   *  no longer knows it. Targets that can't do this cheaply may omit it —
   *  stale tags clear on the next publish. */
  removeTag?(tagId: number | null, context?: PublishContext, uuid?: string): Promise<void>;

  /** Optional (W4b R5): the operation that last wrote each published page
   *  (by uuid) or tag (by uuid, or by id in older operations). A missing key means the item is absent; null
   *  means present without a marker. Targets that omit it cannot be looked up,
   *  so their uncertain operations go to manual review. */
  operationMarkers?(kind: 'page' | 'tag', ids: string[]): Promise<Map<string, string | null>>;

  // ── Live-state reads ─────────────────────────────────────────────────────
  // Optional; only the first adapter that implements them serves the admin UI
  // (publish badges, live-vs-draft diffing). Write-only targets omit them.

  getLiveLect?(uuid: string): Promise<string | null>;
  liveMap?(uuids: string[]): Promise<Map<string, LivePageSnapshot>>;
  listLiveByTypes?(pageTypes: string[]): Promise<LivePageSnapshot[]>;
}

export interface PublishLectRule {
  keep?: string[];
  drop?: string[];
}

/** Authenticated transport supplied by the plugin platform for a target. */
export interface PublishPluginTarget {
  id: string;
  approvalKey?: string;
  /** True when the target manifest declares both pageRevisions and staleRevisionErrors (Plugin §12). */
  supportsRevisions?: boolean;
  accepts(pageType: string | null): boolean;
  hidesContacts: boolean;
  send(path: string, body: unknown, operationId?: string, pageRevision?: number): Promise<Response>;
}
