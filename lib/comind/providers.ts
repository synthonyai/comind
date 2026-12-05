/**
 * CoMind provider interfaces — the three "cords" that connect the cognitive
 * layer to the outside world. A host embedding CoMind implements these to plug
 * in its own backend:
 *
 *   - MemoryStore       — where memories live and how to find them
 *   - EmbeddingProvider — turn text into a vector
 *   - LLMProvider       — talk to a language model, one named job at a time
 *
 * Design notes:
 * - Scoping is `contextId`-only. "User"/tenant is the host's multi-tenancy
 *   concept, not a cognitive one — the store adapter handles any user scoping
 *   internally. The library's vocabulary stays generic.
 * - All methods speak in CoMind's own core types (see `./types`), never database
 *   rows. A database schema is one *mapping* of these types, done inside the
 *   adapter.
 * - `searchSimilar` takes a *vector*, not text: the store never embeds. The
 *   orchestration layer embeds the query (via EmbeddingProvider) and passes the
 *   vector in. This is what lets the store and embedder be swapped independently.
 */

import type { z } from 'zod';
import type {
  MemoryEntry,
  MemoryArtifact,
  MemoryArtifactType,
  MemoryLink,
  MemoryType,
  AttributionType,
  Context,
  AgentProfile,
  Goal,
  GoalStatus,
  GoalSigns,
  GoverningItem,
  GoverningKind,
  GoverningSuggestion,
  KnownName,
  Routine,
  RoutineRun,
  RoutineStep,
  RoutineTrigger,
} from '@/lib/comind/types';

// ---------------------------------------------------------------------------
// MemoryStore — persistence + retrieval. "Store + find", nothing more.
// ---------------------------------------------------------------------------

/** Fields the orchestration layer supplies when creating a memory entry. */
export interface NewMemoryEntry {
  contextId: string;
  type: MemoryType;
  content: string;
  title?: string | null;
  subtype?: string | null;
  tags?: string[];
  /** Names it mentions, when already known (otherwise `nameMemories` fills them in). */
  names?: string[];

  /**
   * Pre-computed by the EmbeddingProvider in the orchestration layer. The store
   * persists it as-is; it does not embed. `null`/omitted means "not embedded".
   */
  embedding?: number[] | null;

  /** When the memory is considered to have happened. Defaults to now. */
  timestamp?: Date;

  importanceScore?: number;
  confidence?: number;
  attributionType?: AttributionType;
  derivedFromId?: string | null;

  sourceType?: string | null;
  sourceId?: string | null;
  sourceUri?: string | null;

  /**
   * Found only from its own context: recall from any other context leaves it out
   * (e.g. a full copy of something whose parts are also stored where they belong,
   * so the other contexts don't find the same words twice). Default false.
   */
  homeOnly?: boolean;
}

/** Mutable fields on an existing memory entry. */
export interface MemoryEntryPatch {
  content?: string;
  title?: string | null;
  tags?: string[];
  names?: string[];
  /** Pass a fresh vector when content changed; store persists it atomically. */
  embedding?: number[] | null;
  importanceScore?: number;
  confidence?: number;
}

/** Plain (non-similarity) listing filters. */
export interface MemoryEntryFilters {
  /** One context's entries; omit for every context (home-only entries included: a listing is asked for on purpose). */
  contextId?: string;
  tagsAny?: string[];
  /** Only entries whose `timestamp` is at or after `from` and before `to`. */
  from?: Date;
  to?: Date;
  /** Newest first (default) or oldest first. */
  order?: 'newest' | 'oldest';
  limit?: number;
}

/** A vector similarity query. The store computes the distance — cosine (see `SimilarityHit.distance`). */
export interface SimilaritySearch {
  /** Query vector, already produced by the EmbeddingProvider. */
  vector: number[];
  contextId?: string | null;
  tagsAny?: string[];
  /** Candidate pool size (orchestration reranks + trims afterward). */
  limit?: number;
  /**
   * Where the search is made from. A `homeOnly` entry is returned only when this
   * is its context (and never when this is omitted).
   */
  homeContextId?: string | null;
  /**
   * Return home-only entries whatever context the search is made from — a
   * deliberate lookup (memory tools), not the automatic recall before a reply.
   */
  anyHome?: boolean;
  /** Only memories from this time (entries by `timestamp`, artifacts by `createdAt`): at or after `from`, before `to`. */
  from?: Date;
  to?: Date;
}

/** One nearest-neighbour result: the full entry plus its raw distance. */
export interface SimilarityHit {
  entry: MemoryEntry;
  /**
   * COSINE distance: `1 - cosine similarity` (0 = same meaning, smaller = closer).
   * Recall scores similarity as `1 - distance`, so any other metric (e.g. L2 /
   * pgvector `<->`) silently breaks ranking — use pgvector `<=>`.
   */
  distance: number;
}

/**
 * One nearest-neighbour artifact result: the full artifact, the entry ids it was
 * derived from (for prefer-artifact dedup), plus its raw distance. Artifacts ride
 * the same recall pipeline as entries (Bucket C / P2).
 */
export interface ArtifactSimilarityHit {
  artifact: MemoryArtifact;
  /** Source entries this artifact was distilled from (provenance). */
  sourceEntryIds: string[];
  /**
   * COSINE distance: `1 - cosine similarity` (0 = same meaning, smaller = closer).
   * Recall scores similarity as `1 - distance`, so any other metric (e.g. L2 /
   * pgvector `<->`) silently breaks ranking — use pgvector `<=>`.
   */
  distance: number;
}

/**
 * A name to look for, with every way it's written (the name itself + its
 * aliases). A memory mentions it when ANY spelling is in its `names` list or
 * appears in its content as a whole word (case-sensitive — "Will" ≠ "will").
 */
export interface NameQuery {
  name: string;
  spellings: string[];
}

/** Memories that mention any of the names. */
export interface NameSearch {
  names: NameQuery[];
  contextId?: string | null;
  /** Per table. */
  limit?: number;
  /** Where the search is made from: `homeOnly` entries elsewhere are left out (as in `SimilaritySearch`). */
  homeContextId?: string | null;
}

/** Memories found by name. Rows carry their stored `embedding` (recall scores them by meaning too). */
export interface NameSearchResult {
  entries: MemoryEntry[];
  artifacts: { artifact: MemoryArtifact; sourceEntryIds: string[] }[];
}

/** Listing filter for goals. */
export interface GoalFilters {
  contextId: string;
  /** When set, only goals with this status (e.g. 'ACTIVE'). Omit for all. */
  status?: GoalStatus;
}

/** Fields supplied when creating a goal. */
export interface NewGoal {
  contextId: string;
  title: string;
  description?: string | null;
  status?: GoalStatus;
  weight?: number;
  order?: number | null;
  outranks?: boolean;
  /** Ongoing, no finish line (default false). See `Goal.standing`. */
  standing?: boolean;
  /** Ids of goals this one supports (default none). See `Goal.supports`. */
  supports?: string[];
  /** See `Goal.signs` (default none). */
  signs?: Partial<GoalSigns>;
  parentId?: string | null;
}

/**
 * Mutable fields on an existing goal — the goal *lifecycle* surface (#14): a goal
 * is the fast-changing sub-priority layer, so its status/weight/title/order can
 * move. Completing a goal (`status: 'COMPLETED'`) drops it from the ACTIVE set
 * `listGoals` feeds the intention lens, so the *same memory pile re-ranks* under
 * the surviving goals (#4/#13) — the lens shifts beneath a core that doesn't.
 *
 * Governing memory is changed by the person (through the host), never by the
 * mind on its own: these setters are the person's direct edits. `parentId`
 * (goal reparenting) is omitted: it's structural, not lifecycle.
 */
export interface GoalPatch {
  status?: GoalStatus;
  weight?: number;
  title?: string;
  description?: string | null;
  order?: number | null;
  outranks?: boolean;
  standing?: boolean;
  /** Replaces the whole list. */
  supports?: string[];
  /** Replaces each list given. */
  signs?: Partial<GoalSigns>;
}

/** A governing item as supplied on create (inline with a context/profile, or on its own). */
export interface GoverningItemInput {
  text: string;
  /** 0–1 within its kind; default 0.5. */
  priority?: number;
  /** Default false. */
  outranks?: boolean;
  order?: number | null;
}

/** Shorthand on create: a plain string is an item at default priority that doesn't outrank. */
export type GoverningItemSeed = string | GoverningItemInput;

/** Normalise a seed to a full input (used by stores). */
export function governingInput(seed: GoverningItemSeed): GoverningItemInput {
  return typeof seed === 'string' ? { text: seed } : seed;
}

/**
 * Create one governing item. It is stored with its owner: `watchWord` on the
 * context, `directive` on the context's agent profile (which must exist).
 */
export interface NewGoverningItem extends GoverningItemInput {
  contextId: string;
  kind: GoverningKind;
}

/** Mutable fields on a governing item (its kind and owner never change). */
export interface GoverningItemPatch {
  text?: string;
  priority?: number;
  outranks?: boolean;
  order?: number | null;
}

/** A routine as created; `steps` are created with it, in order. */
export interface NewRoutine {
  contextId: string;
  name: string;
  trigger: RoutineTrigger;
  phrases?: string[];
  when?: string | null;
  order?: number | null;
  steps?: { title: string; text: string; required?: boolean }[];
}

/** Mutable fields on a routine (its owner never changes; steps have their own verbs). */
export interface RoutinePatch {
  name?: string;
  trigger?: RoutineTrigger;
  phrases?: string[];
  when?: string | null;
  order?: number | null;
}

/** A step added to a routine; without `order` it goes last. `required` defaults to true. */
export interface NewRoutineStep {
  routineId: string;
  title: string;
  text: string;
  required?: boolean;
  order?: number;
}

export interface RoutineStepPatch {
  title?: string;
  text?: string;
  required?: boolean;
  order?: number;
}

/** A suggestion as created (by the mind, via the host). */
export interface NewGoverningSuggestion {
  contextId: string;
  kind: GoverningSuggestion['kind'];
  text: string;
  priority?: number;
  rationale?: string | null;
  /** For a goal. */
  standing?: boolean;
  /** For a goal. */
  supports?: string[];
}

/** Mutable fields on a context — the person's direct edits. */
export interface ContextPatch {
  name?: string;
  seedIntent?: string | null;
  whyItMatters?: string | null;
  description?: string | null;
  direction?: string | null;
  summary?: string | null;
  themes?: string[];
  constraints?: string[];
  assumptions?: string[];
  /** Move the context under another (null = top level). Changes what it inherits. */
  parentId?: string | null;
}

/** Mutable fields on an agent profile. */
export interface AgentProfilePatch {
  name?: string | null;
  description?: string | null;
}

/**
 * Fields supplied when the memory critic creates a derived artifact (Bucket C).
 * Like entries, the embedding is PRE-COMPUTED by the orchestration layer (via the
 * EmbeddingProvider) and persisted as-is — the store never embeds.
 */
export interface NewArtifact {
  contextId: string;
  type: MemoryArtifactType;
  content: string;
  title?: string | null;
  confidence?: number;
  tags?: string[];
  names?: string[];
  embedding?: number[] | null;
  /** Source entries this artifact was distilled from (provenance / ArtifactSourceLink). */
  sourceEntryIds: string[];
  /** Goals this artifact serves; ids not in this context are dropped by the store. */
  goalLinks?: { goalId: string; strength?: number; rationale?: string }[];
  /** When the meaning was formed, if not now (e.g. distilled from an imported conversation). Default: now. */
  createdAt?: Date;
}

/** Fields supplied when creating a new context. */
export interface NewContext {
  name: string;
  seedIntent?: string | null;
  whyItMatters?: string | null;
  direction?: string | null;
  description?: string | null;
  themes?: string[];
  constraints?: string[];
  assumptions?: string[];
  watchWords?: GoverningItemSeed[];
  parentId?: string | null;
  /**
   * Mark this as the root context. The store keeps at most one per scope and
   * rejects a second.
   */
  isRoot?: boolean;
}

/** Fields supplied when creating a new agent profile. */
export interface NewAgentProfile {
  name?: string | null;
  homeContextId?: string | null;
  description?: string | null;
  directives?: GoverningItemSeed[];
}

/**
 * Fields supplied when linking one memory entry to another. `type` is the
 * host's own edge vocabulary (e.g. "related", "follows", "contradicts") — the
 * library attaches no meaning to it.
 */
export interface NewMemoryLink {
  fromId: string;
  toId: string;
  type: string;
  /** Edge strength, default 1. */
  weight?: number;
  /** Who made the link: the person (`USER_EXPLICIT`, default) or the mind (`AGENT_INFERRED`). */
  attributionType?: AttributionType;
  rationale?: string | null;
}

/** Which links to list for an entry. */
export interface MemoryLinkFilters {
  entryId: string;
  /** `from` = links leaving the entry, `to` = links arriving at it, `both` (default). */
  direction?: 'from' | 'to' | 'both';
  /** Only links of this type. Omit for all types. */
  type?: string;
}

/**
 * Domain-level memory persistence. The cognitive layer never sees SQL; each
 * implementation does similarity its own way (pgvector `<->`, in-memory cosine,
 * a vector DB, …) behind `searchSimilar`.
 */
export interface MemoryStore {
  // --- Memory entries ---
  createMemoryEntry(input: NewMemoryEntry): Promise<MemoryEntry>;
  updateMemoryEntry(id: string, patch: MemoryEntryPatch): Promise<MemoryEntry>;
  getMemoryEntry(id: string): Promise<MemoryEntry | null>;
  listMemoryEntries(filters: MemoryEntryFilters): Promise<MemoryEntry[]>;

  /** Core retrieval primitive: nearest neighbours to a query vector. */
  searchSimilar(query: SimilaritySearch): Promise<SimilarityHit[]>;

  /**
   * Nearest-neighbour search over derived artifacts (Bucket C / P2). Same vector
   * math as `searchSimilar`; artifacts are context-scoped (no per-user filter).
   */
  searchSimilarArtifacts(query: SimilaritySearch): Promise<ArtifactSimilarityHit[]>;

  /** Fetch a derived artifact by id (used to hydrate reranked artifact rows). */
  getArtifact(id: string): Promise<MemoryArtifact | null>;

  /**
   * The most-recently-created carryover in a context, or null: a `SUMMARY`
   * artifact tagged `CARRYOVER_TAG` ("carryover"). This is the "where we left off"
   * thread, loaded by rule at wake and in every guide reply, not via semantic
   * recall. Untagged SUMMARYs (the critic's arc recaps) don't count. Newest wins.
   */
  getLatestSummary(contextId: string): Promise<MemoryArtifact | null>;

  /**
   * Directly set an artifact's `consolidationScore` (clamped to [0,1]) — the
   * standing signal. This is the manual override behind the library's
   * promote/demote; the schema's living loop otherwise accrues consolidation
   * through use (`activateArtifacts`). Returns the updated artifact, or null if
   * it does not exist. (A later activation may recompute this from
   * activationCount; refined promote/decay policy is v0.3.)
   */
  setArtifactConsolidation(id: string, consolidationScore: number): Promise<MemoryArtifact | null>;

  // --- Names (the people, places and things memories mention) ---
  /** Set the names an artifact mentions (entries use `updateMemoryEntry`). */
  setArtifactNames(id: string, names: string[]): Promise<void>;
  /** Memories (entries + artifacts) that mention any of the names — see `NameQuery` for the rule. */
  searchByNames(query: NameSearch): Promise<NameSearchResult>;
  /**
   * How many memories (entries + artifacts, across contexts) mention each name,
   * by the same rule, and how many memories there are in all — recall weighs a
   * rare name more than a common one.
   */
  countNames(names: NameQuery[]): Promise<{ total: number; counts: Record<string, number> }>;

  // --- Reach (how much of the memory a text fits) ---
  /**
   * For each vector, how many memories (entries + artifacts, across contexts,
   * that have a vector) are at least `minSimilarity` close to it by cosine, and
   * how many memories have a vector in all. `counts[i]` belongs to `vectors[i]`.
   * Recall uses it to weigh a governing item that fits most memories less than
   * one that fits a few.
   */
  countSimilar(query: { vectors: number[][]; minSimilarity: number }): Promise<{ total: number; counts: number[] }>;
  /** Every name the mind has met, with its aliases. */
  listKnownNames(): Promise<KnownName[]>;
  /** Add names / aliases: a new name is created; an existing one gains any new aliases (never loses one). */
  saveKnownNames(names: KnownName[]): Promise<void>;

  /**
   * The "promoted" artifacts in a context — the packet's promoted slice. Derived
   * beliefs whose `consolidationScore >= minConsolidation` (i.e. settled enough
   * to ride the standing state), ordered by consolidation desc, capped at
   * `limit`. `SUMMARY` artifacts are excluded — those play the carryover role.
   */
  listPromotedArtifacts(contextId: string, minConsolidation: number, limit?: number): Promise<MemoryArtifact[]>;

  /**
   * Create a derived artifact (Bucket C). Persists the pre-computed embedding,
   * records provenance (sourceEntryIds -> ArtifactSourceLink), and writes the
   * critic's goal links (dropping any goalId not in this context).
   */
  createArtifact(input: NewArtifact): Promise<MemoryArtifact>;

  /**
   * Tier-aware clear (v0.2 item D) — HARD-FORGET a context's episodic + derived
   * memory while the standing self survives. Deletes:
   *   - ALL `MemoryEntry` rows in the context (the episodic tier), and
   *   - all `MemoryArtifact` rows EXCEPT `type === 'SUMMARY'` (the derived tier;
   *     promoted beliefs included — promotion is standing, not immunity).
   * KEEPS, by tier:
   *   - governing memory — `Context` / `AgentProfile` / `Goal` (constitutive), and
   *   - the carryover `SUMMARY`(s) — the "where we left off" thread (same
   *     SUMMARY-exclusion rule as `listPromotedArtifacts`).
   * So a `wake()` after a clear RECONSTRUCTS the standing state (identity +
   * carryover) from what survived, with no engine running — continuity lives in
   * the DATA, not a live loop.
   *
   * This is a genuine memory operation (hard delete), deliberately NOT the
   * app-layer soft-delete / `archivedAt` retention concern the cognitive layer
   * excludes by design (see docs/HowDoesCognitiveLayerWork.md). Returns the count
   * of rows removed per tier.
   */
  clearContextMemory(contextId: string): Promise<{ entries: number; artifacts: number }>;

  // --- The living loop (activation feedback) ---
  // Implementations MUST apply the shared rule in lib/comind/activation.ts so
  // recall behaves consistently across backends. Returns the number of rows hit.

  /** Reinforce recalled memory entries that were used this turn. */
  activateEntries(ids: string[]): Promise<number>;
  /** Reinforce recalled artifacts that were used this turn (same rule as entries). */
  activateArtifacts(ids: string[]): Promise<number>;

  // --- Links between memory entries (the associative graph) ---
  /**
   * Create a typed edge between two entries. Creating the same (from, to, type)
   * edge twice returns the existing link rather than duplicating it.
   */
  createLink(input: NewMemoryLink): Promise<MemoryLink>;
  /** Links touching an entry, newest first. */
  listLinks(filters: MemoryLinkFilters): Promise<MemoryLink[]>;

  // --- Context, goals & agent profile (so the library is self-contained) ---
  createContext(input: NewContext): Promise<Context>;
  getContext(id: string): Promise<Context | null>;
  /** Every active context (the memory tools name them, and find them by name). */
  listContexts(): Promise<Context[]>;
  updateContext(id: string, patch: ContextPatch): Promise<Context>;
  /** The context marked `isRoot` for this store's scope. Null if none. */
  getRootContextId(): Promise<string | null>;
  createGoal(input: NewGoal): Promise<Goal>;
  /**
   * Patch a goal's lifecycle fields (status/weight/title/order). Completing a goal
   * removes it from the ACTIVE set the intention lens is built from, shifting recall
   * focus without touching the persistent identity core (#4/#13/#14).
   */
  updateGoal(id: string, patch: GoalPatch): Promise<Goal>;
  /** Goals for a context (intention weighting + goal-link validation). */
  listGoals(filters: GoalFilters): Promise<Goal[]>;
  createAgentProfile(input: NewAgentProfile): Promise<AgentProfile>;
  getAgentProfileForContext(contextId: string): Promise<AgentProfile | null>;
  updateAgentProfile(id: string, patch: AgentProfilePatch): Promise<AgentProfile>;

  // --- Governing items (directives, watch words) ---
  createGoverningItem(input: NewGoverningItem): Promise<GoverningItem>;
  updateGoverningItem(id: string, patch: GoverningItemPatch): Promise<GoverningItem>;
  deleteGoverningItem(id: string): Promise<void>;

  // --- Routines (step-by-step ways of working, owned by a context) ---
  /** A context's routines, by `order` then creation, each with its steps in order. */
  listRoutines(contextId: string): Promise<Routine[]>;
  createRoutine(input: NewRoutine): Promise<Routine>;
  updateRoutine(id: string, patch: RoutinePatch): Promise<Routine>;
  /** Deletes the routine with its steps and runs. */
  deleteRoutine(id: string): Promise<void>;
  createRoutineStep(input: NewRoutineStep): Promise<RoutineStep>;
  updateRoutineStep(id: string, patch: RoutineStepPatch): Promise<RoutineStep>;
  deleteRoutineStep(id: string): Promise<void>;
  /** Record that a routine was started. */
  createRoutineRun(input: { routineId: string; contextId: string; startedAt?: Date }): Promise<RoutineRun>;
  updateRoutineRun(id: string, patch: { doneStepIds?: string[]; skippedStepIds?: string[] }): Promise<RoutineRun>;
  /** A context's runs started at or after `since`, oldest first. */
  listRoutineRuns(filters: { contextId: string; since: Date }): Promise<RoutineRun[]>;

  // --- Suggestions: governing changes the mind proposes, awaiting the person's OK ---
  createSuggestion(input: NewGoverningSuggestion): Promise<GoverningSuggestion>;
  getSuggestion(id: string): Promise<GoverningSuggestion | null>;
  /** A context's suggestions, oldest first; only `status` ones when given. */
  listSuggestions(contextId: string, status?: GoverningSuggestion['status']): Promise<GoverningSuggestion[]>;
  setSuggestionStatus(id: string, status: GoverningSuggestion['status']): Promise<GoverningSuggestion>;
}

// ---------------------------------------------------------------------------
// EmbeddingProvider — text -> vector.
// ---------------------------------------------------------------------------

/**
 * Turns text into a semantic vector. The `embed` / `embedQuery` split is kept
 * deliberately: some models (e.g. bge) use different instruction prefixes for
 * stored documents vs. search queries, which affects recall quality.
 */
export interface EmbeddingProvider {
  /** Output dimension. The Phase 7 guardrail checks this against the store. */
  readonly dimensions: number;

  /**
   * Optional: the cosine similarity at which, FOR THIS MODEL, a memory starts
   * being about the same thing as the query (e.g. ~0.55 for EmbeddingGemma,
   * lower for models whose unrelated text already scores low). Recall drops
   * anything below it before ranking, so an unrelated message recalls nothing.
   * Omit for no cutoff. Apps can override it via `createComind({ intention:
   * { relevanceFloor } })`.
   */
  readonly relevanceFloor?: number;

  /** Embed text that will be stored as a memory/document. */
  embed(text: string): Promise<number[]>;

  /** Embed text that is being used as a search query. */
  embedQuery(text: string): Promise<number[]>;
}

// ---------------------------------------------------------------------------
// LLMProvider — the language model, called one named job at a time.
// ---------------------------------------------------------------------------

/**
 * Which job the library is doing when it calls the model. Every call carries
 * one, so a host can route jobs to different models (a strong model for
 * replies, a cheaper one for background extraction) and record which job made
 * which call. The library never picks a model itself.
 *
 * - `reply`      — the guide answering the person (streamed).
 * - `extraction` — distilling durable meaning (decisions, insights, tasks…) from
 *                  an exchange, after the reply.
 * - `summary`    — writing the mind's own understanding of a context.
 * - `drafting`   — proposing governing memory (goals, watch words) from
 *                  what the person said.
 * - `names`      — listing the people, places and named things memories mention
 *                  (a small, cheap job).
 *
 * Reserved for jobs the library will add: `coherence`, `loop-closing`. A host may
 * route its OWN jobs through the same provider under its own names.
 */
export type LibraryJob = 'reply' | 'extraction' | 'summary' | 'drafting' | 'names' | 'coherence' | 'loop-closing' | 'reflection';
export type LLMJob = LibraryJob | (string & {});

/** One message in a conversation. */
export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * The model behind the mind. CoMind owns the prompts and output schemas; the
 * provider owns the model choice (and may choose per `job`), so swapping models
 * never touches the cognitive layer.
 */
export interface LLMProvider {
  /** Fill a CoMind-owned schema from a prompt. */
  generateStructured<T>(params: {
    job: LLMJob;
    prompt: string;
    schema: z.ZodType<T>;
    temperature?: number;
  }): Promise<T>;

  /** Stream a free-text reply, chunk by chunk, for a conversation. */
  streamText(params: {
    job: LLMJob;
    system: string;
    messages: ChatMessage[];
    temperature?: number;
  }): AsyncIterable<string>;

  /**
   * Optional: stream a reply while the model may call tools (the memory tools).
   * The provider runs the loop: when the model calls a tool it awaits `runTool`
   * and hands the result back, then carries on, until the model answers.
   * `maxRounds` caps how many times the model may call tools; after that it must
   * answer without them. Yields only the reply's text. A provider without it
   * means the guide can't look things up (the library falls back to `streamText`).
   */
  streamWithTools?(params: {
    job: LLMJob;
    system: string;
    messages: ChatMessage[];
    tools: LLMTool[];
    runTool: (call: { name: string; input: unknown }) => Promise<string>;
    maxRounds: number;
    temperature?: number;
  }): AsyncIterable<string>;
}

/** A tool the model may call: a name, what it's for, and its input as JSON Schema. */
export interface LLMTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
