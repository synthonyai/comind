// lib/comind/intentions.ts
import type { EmbeddingProvider, MemoryStore, NameQuery } from "@/lib/comind/providers";
import type { MemoryArtifact, MemoryEntry } from "@/lib/comind/types";
import { findNamesInText, memoryMentions, nameRarity } from "@/lib/comind/names";
import { loadAncestorIds } from "@/lib/comind/continuity";

/**
 * Phase 5 injection seam. The recall path embeds the query with an injected
 * EmbeddingProvider and searches an injected MemoryStore. When omitted, the
 * batteries-included default adapters are used (keeps the app + oracle working).
 */
export interface RecallDeps {
  embeddings?: EmbeddingProvider;
  store?: MemoryStore;
  /** How governing items weigh against each other in recall (defaults below). */
  intention?: IntentionSettings;
}

/**
 * The order BETWEEN kinds of governing memory. Each number is the recall weight
 * of an item of that kind at MEDIUM priority (0.5); an item's own priority (0–1)
 * scales it from 0× to 2× (goals use their `weight` as priority — standing and
 * completable alike, and a goal's signs count at its weight). `seedIntent` is a
 * context's single intent line and has no priority.
 */
export interface KindWeights {
  seedIntent: number;
  goal: number;
  directive: number;
  watchWord: number;
}

/** Defaults: goals lead; directives and watch words follow. */
export const DEFAULT_KIND_WEIGHTS: KindWeights = {
  seedIntent: 1.5,
  goal: 0.75,   // a goal at weight 1 → 1.5
  directive: 0.9,
  watchWord: 0.6,
};

/** Default multiplier for governing memory inherited from ancestor contexts. */
export const DEFAULT_INHERITED_WEIGHT = 1.25;

export interface IntentionSettings {
  /** Override the order between kinds (any subset). */
  kindWeights?: Partial<KindWeights>;
  /**
   * Multiplier for goals and watch words INHERITED from the contexts between
   * the root and this one (its ancestors) — default 1.25, so a parent's items
   * weigh a little more than the context's own at the same priority. 1 = same
   * weight. Outranking items are unaffected (they sit in their own band, above
   * everything). Directives don't flow down: they belong to their own agent.
   */
  inheritedWeight?: number;
  /**
   * Minimum cosine similarity to the query for a memory to be recalled at all.
   * Overrides the embedding provider's `relevanceFloor`; 0 turns the cutoff off.
   * Goals only reorder memories that pass it — they can't pull in
   * one that isn't about the message.
   */
  relevanceFloor?: number;
  /**
   * How close in meaning (cosine) a memory must be to a governing item — a goal,
   * one of its signs, the seed intent, a directive or a watch word — for that item
   * to boost it: no boost below `from`, full boost from `to`. Defaults: `from` =
   * the relevance floor (this setting's, else the embedding provider's, else 0);
   * `to` = `from` + 0.15.
   */
  goalMatch?: { from?: number; to?: number };
  /**
   * How much a governing item's reach counts against it. An item that fits most
   * of the person's memories (in a journal, "I write down what's on my mind")
   * can't tell one memory from another, so its boost is scaled by
   * (1 − share it fits) ^ `exponent` — default 2: an item fitting 60% of
   * memories keeps 16% of its boost, one fitting 10% keeps 81%. 0 turns it off.
   * Below `minMemories` (default 20) memories in all, shares are too noisy and
   * nothing is scaled.
   */
  reach?: { exponent?: number; minMemories?: number };
  /**
   * Whether the ROOT context's governing memory (the part that applies
   * everywhere) boosts recall. Default true. An app that hands the root's
   * governing memory to the model in full on every turn may turn it off: there
   * it's already the lens the model thinks with, and because it applies
   * everywhere it fits nearly every memory a little — so it lifts memories that
   * restate it rather than ones about the message. The context's own governing
   * memory and its ancestors' still count.
   */
  includeRoot?: boolean;
}

/** Resolved weights, including the band outranking items sit in (above every other item). */
interface ResolvedWeights extends KindWeights {
  inheritedWeight: number;
  outranksBase: number;
}

function resolveWeights(settings?: IntentionSettings): ResolvedWeights {
  const k = { ...DEFAULT_KIND_WEIGHTS, ...settings?.kindWeights };
  const inheritedWeight = Math.max(0, settings?.inheritedWeight ?? DEFAULT_INHERITED_WEIGHT);
  // The strongest any non-outranking item can be (a top-priority item of the
  // heaviest kind — inherited ones boosted — or a seed intent); outranking
  // items start just above it.
  const top = Math.max(
    k.seedIntent,
    2 * k.directive,
    2 * Math.max(k.goal, k.watchWord) * Math.max(1, inheritedWeight),
  );
  return { ...k, inheritedWeight, outranksBase: top + 0.25 };
}

/** Weight of one governing item: its kind's weight scaled by priority, or the outranking band. */
function itemWeight(w: ResolvedWeights, kind: keyof KindWeights, priority: number, outranks: boolean, layer: Layer = 'own'): number {
  const p = Math.min(1, Math.max(0, priority));
  if (outranks) return w.outranksBase + 0.5 * p;
  return w[kind] * 2 * p * (layer === 'inherited' ? w.inheritedWeight : 1);
}

/** Where governing memory comes from, relative to the context recall runs for. */
type Layer = 'root' | 'inherited' | 'own';

interface MemoryCandidate {
  id: string;
  content: string;
  timestamp: Date;
  dist?: number;
  contextId?: string;
  tags?: string[];
  importanceScore?: number;
  // Operational signals (Bucket B — the living loop)
  accessScore?: number;
  consolidationScore?: number;
  lastActivatedAt?: Date | null;
  // Names the memory mentions (main spellings) — for the `names` signal.
  names?: string[];
  // Names it shares with the query, and how much the rarest one counts (0–1).
  sharedNames?: string[];
  namesScore?: number;
  // Bucket C / P2 — entries and artifacts ride the same rerank. `kind`
  // discriminates them so the assembler hydrates from the right table;
  // `sourceEntryIds` (artifacts only) drives prefer-artifact dedup.
  kind?: 'entry' | 'artifact';
  sourceEntryIds?: string[];
  // The memory's stored vector, when the store returned it — compared to the
  // governing items for the intention signal (dropped once scored).
  embedding?: number[] | null;
}

interface MemoryCandidateWithIntention extends MemoryCandidate {
  intention: number;
  /** Belongs to the context recall ran for. */
  sameContext: boolean;
  // Present only when recall is asked to explain itself.
  matched?: MatchedItem[];
  explanation?: RecallExplanation;
}

// ---------------------------------------------------------------------------
// Explainable recall — WHY a memory came up (opt-in, additive). The ranking is
// identical with or without it; explaining only keeps what the rerank computed.
// ---------------------------------------------------------------------------

/** Which governing item a boost came from, and in which context. */
export interface IntentionSource {
  /** `sign` = one of a goal's signs (`itemId` is the goal). */
  kind: 'seedIntent' | 'goal' | 'sign' | 'directive' | 'watchWord';
  /** The governing item's text (goal title, sign, directive, …). */
  text: string;
  /** The goal's / governing item's id (absent for a seed intent). */
  itemId?: string;
  contextId: string;
  /** True when it came from the root context (applies everywhere). */
  root: boolean;
  /** True when it came from an ancestor context (between the root and this one). */
  inherited: boolean;
  /** True when the item outranks (sits above every non-outranking item). */
  outranks: boolean;
}

/** A governing item a memory is close to in meaning, and what it gave the memory. */
export interface MatchedItem {
  source: IntentionSource;
  /** Cosine similarity between the memory and the item's text. */
  similarity: number;
  /** How related, 0–1: 0 at `goalMatch.from`, 1 at `goalMatch.to` and above. */
  strength: number;
  /** The item's recall weight: its kind × priority (inherited items boosted; outranking ones in their own band). */
  weight: number;
  /**
   * Share of all memories (0–1) this item is close to (at or above `goalMatch.from`);
   * null when not measured (too few memories, or reach turned off).
   */
  reach: number | null;
  /** What reach leaves of its boost: (1 − reach) ^ exponent; 1 when not measured. */
  specificity: number;
  /** What it would give the intention signal: strength × weight (scaled so the heaviest kind of item gives 1) × specificity. */
  boost: number;
}

/** One of the rerank signals: its raw value, its weight, and what it added. */
export interface RecallSignal {
  value: number;
  weight: number;
  contribution: number;
}

export interface RecallExplanation {
  /** The combined rerank score (sum of the signal contributions). */
  score: number;
  signals: {
    similarity: RecallSignal;
    intention: RecallSignal;
    importance: RecallSignal;
    decayedAccess: RecallSignal;
    creationRecency: RecallSignal;
    consolidation: RecallSignal;
    /** A name (person, place, named thing) the query and the memory share — the rarest one's weight. */
    names: RecallSignal;
    /** 1 when the memory belongs to the context recall ran for, else 0. */
    sameContext: RecallSignal;
  };
  /**
   * The governing items the memory is close to in meaning, strongest boost first.
   * The intention signal takes the FIRST one's boost (the strongest single item —
   * many weak matches don't add up).
   */
  matched: MatchedItem[];
  /** Whether the memory belongs to the context recall ran for (the `sameContext` signal). */
  sameContext: boolean;
  /** Artifacts only: source entries this artifact replaced in the results (prefer-artifact dedup). */
  replacedEntryIds: string[];
  /** Names the query and the memory share (main spellings). */
  sharedNames: string[];
}

// ---------------------------------------------------------------------------
// The intention signal — how much a memory relates to what the mind steers by.
// Each governing item (a goal, each of its signs, the seed intent, a directive,
// a watch word) is compared to the memory BY MEANING (cosine of embeddings).
// The signal is the strongest single item's boost: closeness mapped onto
// `goalMatch` (from → to), times the item's weight scaled to the heaviest kind
// of item, times its specificity (an item that fits most memories counts for
// little — see `IntentionSettings.reach`). Taking the strongest one — not a sum —
// means many loose matches can't add up to a full boost. Belonging to the
// context recall runs for is a separate signal (`sameContext`) in the rerank.
// ---------------------------------------------------------------------------

/** Default reach settings (see `IntentionSettings.reach`). */
const DEFAULT_REACH_EXPONENT = 2;
const DEFAULT_REACH_MIN_MEMORIES = 20;
/** How long a measured reach is reused: it moves slowly, and measuring scans every memory. */
const REACH_TTL_MS = 10 * 60 * 1000;
const REACH_CACHE_LIMIT = 5000;
const reachCache = new Map<string, { share: number; total: number; at: number }>();

/** Default distance from `goalMatch.from` to `goalMatch.to` (full boost). */
const DEFAULT_GOAL_MATCH_SPAN = 0.15;

/** One governing item, its recall weight, and where it came from. */
interface GoverningItem {
  weight: number;
  source: IntentionSource;
}

function pushItems(
  items: GoverningItem[],
  texts: string[],
  weight: number,
  source: Omit<IntentionSource, 'text'>
) {
  for (const text of texts) {
    if (text.trim()) items.push({ weight, source: { ...source, text } });
  }
}

async function loadContextItems(
  store: MemoryStore,
  contextId: string,
  items: GoverningItem[],
  layer: Layer,
  w: ResolvedWeights
) {
  const [agent, context, goals] = await Promise.all([
    // An agent's directives are about that agent: they don't flow down.
    layer === 'inherited' ? null : store.getAgentProfileForContext(contextId),
    store.getContext(contextId),
    store.listGoals({ contextId, status: 'ACTIVE' }),
  ]);
  const at = { contextId, root: layer === 'root', inherited: layer === 'inherited' };

  // Seed intent — the context's guiding intent line (no priority of its own).
  if (context?.seedIntent) {
    pushItems(items, [context.seedIntent], w.seedIntent, { kind: 'seedIntent', ...at, outranks: false });
  }

  // Goals — priority is the goal's weight. Its signs (concrete, observable)
  // count at the same weight: they're how an abstract goal shows up in text.
  for (const goal of goals) {
    const outranks = goal.outranks ?? false;
    const weight = itemWeight(w, 'goal', goal.weight ?? 0.5, outranks, layer);
    pushItems(items, [goal.title], weight, { kind: 'goal', itemId: goal.id, ...at, outranks });
    const signs = [...(goal.signs?.positive ?? []), ...(goal.signs?.negative ?? [])];
    pushItems(items, signs, weight, { kind: 'sign', itemId: goal.id, ...at, outranks });
  }

  // Watch words (the context's) and directives (the agent's).
  for (const item of [...(context?.watchWords ?? []), ...(agent?.directives ?? [])]) {
    pushItems(items, [item.text], itemWeight(w, item.kind, item.priority, item.outranks, layer),
      { kind: item.kind, itemId: item.id, ...at, outranks: item.outranks });
  }
}

/** Every governing item recall weighs for this context: the root's, its ancestors', its own. */
async function loadGoverningItems(
  contextId: string,
  store: MemoryStore,
  w: ResolvedWeights,
  includeRoot: boolean = true
): Promise<GoverningItem[]> {
  const items: GoverningItem[] = [];
  const rootContextId = await store.getRootContextId();
  // Layers, broadest first: the root (applies everywhere), then the ancestors
  // between it and this context (their governing memory flows down), then the
  // context's own. The root's can be left out (`IntentionSettings.includeRoot`).
  if (rootContextId && includeRoot) {
    await loadContextItems(store, rootContextId, items, 'root', w);
  }
  if (contextId !== rootContextId) {
    for (const ancestorId of await loadAncestorIds(store, contextId)) {
      await loadContextItems(store, ancestorId, items, 'inherited', w);
    }
    await loadContextItems(store, contextId, items, 'own', w);
  }
  return items;
}

// Governing items change rarely and are short, so their vectors are kept per
// embedding provider (bounded) — each text is embedded once per process.
const ITEM_VECTOR_CACHE_LIMIT = 2000;
const itemVectors = new WeakMap<EmbeddingProvider, Map<string, number[]>>();

async function embedItemTexts(embeddings: EmbeddingProvider, texts: string[]): Promise<number[][]> {
  let cache = itemVectors.get(embeddings);
  if (!cache) itemVectors.set(embeddings, (cache = new Map()));
  const missing = [...new Set(texts.filter((t) => !cache!.has(t)))];
  // An item is "what to look for", so it's embedded as a query; memories are documents.
  const vectors = await Promise.all(missing.map((t) => embeddings.embedQuery(t)));
  missing.forEach((t, i) => cache!.set(t, vectors[i]));
  while (cache.size > ITEM_VECTOR_CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
  return texts.map((t) => cache!.get(t)!);
}

/**
 * Each item's reach — the share of all memories it's close to (≥ `from`) — and
 * what that leaves of its boost. Measured through the store, reused for a few
 * minutes per `cacheKey` (reach moves slowly; measuring scans every memory).
 */
async function measureReach(
  store: MemoryStore,
  texts: string[],
  vectors: number[][],
  from: number,
  settings: IntentionSettings | undefined,
  cacheKey: string | undefined,
): Promise<{ reach: number | null; specificity: number }[]> {
  const exponent = settings?.reach?.exponent ?? DEFAULT_REACH_EXPONENT;
  const minMemories = settings?.reach?.minMemories ?? DEFAULT_REACH_MIN_MEMORIES;
  const unmeasured = texts.map(() => ({ reach: null, specificity: 1 }));
  if (exponent <= 0 || texts.length === 0) return unmeasured;

  const now = Date.now();
  const keyOf = (t: string) => (cacheKey ? `${cacheKey}\u0000${from}\u0000${t}` : null);
  const known = texts.map((t) => {
    const k = keyOf(t);
    const hit = k ? reachCache.get(k) : undefined;
    return hit && now - hit.at < REACH_TTL_MS ? hit : null;
  });
  const missing = [...new Set(texts.filter((_, i) => !known[i]))];
  if (missing.length) {
    const { total, counts } = await store.countSimilar({
      vectors: missing.map((t) => vectors[texts.indexOf(t)]),
      minSimilarity: from,
    });
    missing.forEach((t, j) => {
      const share = total > 0 ? counts[j] / total : 0;
      const k = keyOf(t);
      const entry = { share, total, at: now };
      if (k) reachCache.set(k, entry);
      known[texts.indexOf(t)] = entry;
      texts.forEach((x, i) => { if (x === t) known[i] = entry; });
    });
    while (reachCache.size > REACH_CACHE_LIMIT) reachCache.delete(reachCache.keys().next().value as string);
  }
  return known.map((r) =>
    !r || r.total < minMemories
      ? { reach: null, specificity: 1 }
      : { reach: r.share, specificity: Math.pow(Math.max(0, 1 - r.share), exponent) }
  );
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/**
 * Score each candidate's intention: how close in meaning it is to the governing
 * items, plus the same-context boost. Uses the memory's stored embedding when the
 * store returned it (`entry.embedding` / `artifact.embedding`), else embeds it.
 */
export async function annotateWithIntention(
  contextId: string,
  candidates: MemoryCandidate[],
  deps: {
    store: MemoryStore;
    embeddings: EmbeddingProvider;
    settings?: IntentionSettings;
    /** Whose memories these are — lets a measured reach be reused for a few minutes. Omit to measure every time. */
    cacheKey?: string;
  },
  explain: boolean = false
): Promise<MemoryCandidateWithIntention[]> {
  const { store, embeddings, settings } = deps;
  const w = resolveWeights(settings);
  const items = await loadGoverningItems(contextId, store, w, settings?.includeRoot ?? true);
  const itemVecs = await embedItemTexts(embeddings, items.map((i) => i.source.text));

  const from = settings?.goalMatch?.from ?? settings?.relevanceFloor ?? embeddings.relevanceFloor ?? 0;
  const to = Math.max(from + 1e-6, settings?.goalMatch?.to ?? from + DEFAULT_GOAL_MATCH_SPAN);
  const reaches = await measureReach(store, items.map((i) => i.source.text), itemVecs, from, settings, deps.cacheKey);
  // The heaviest a non-outranking item can be — its boost is 1; outranking items cap at 1 too.
  const top = w.outranksBase - 0.25;

  return Promise.all(candidates.map(async ({ embedding, ...candidate }) => {
    const vector = embedding?.length ? embedding : await embeddings.embed(candidate.content);
    const matched: MatchedItem[] = [];
    let best = 0;
    items.forEach((item, i) => {
      const similarity = cosine(vector, itemVecs[i]);
      const strength = Math.min(1, Math.max(0, (similarity - from) / (to - from)));
      if (strength <= 0) return;
      const { reach, specificity } = reaches[i];
      const boost = strength * Math.min(1, item.weight / top) * specificity;
      best = Math.max(best, boost);
      if (explain) matched.push({ source: item.source, similarity, strength, weight: item.weight, reach, specificity, boost });
    });
    const sameContext = candidate.contextId === contextId;
    const intention = Math.min(1, best);
    if (!explain) return { ...candidate, intention, sameContext };
    matched.sort((a, b) => b.boost - a.boost || b.similarity - a.similarity);
    return { ...candidate, intention, matched, sameContext };
  }));
}

// Bucket B — six-signal rerank. Two TIME axes, deliberately split (they answer
// different questions and pair with different durability signals):
//   • creationRecency (from `timestamp`) — freshness/topicality; the BOOTSTRAP
//     that carries a brand-new memory before it's ever been retrieved.
//   • decayedAccess (accessScore × use-recency from `lastActivatedAt`) — the
//     fast/fragile "recently reached" signal; high right after use, fades without.
//   • consolidationScore — the slow/durable floor that keeps a heavily-used but
//     not-recently-used memory reachable (so use-recency decay can't over-punish
//     established memories). This is the fast/fragile vs. slow/durable split.
// Disuse fades LAZILY here (no batch sweep): a memory that isn't recalled is
// never written, so the time since `lastActivatedAt` grows and decayedAccess
// shrinks on its own at read time.
export function rerankWithIntention(
  candidates: MemoryCandidateWithIntention[],
  options: {
    similarityWeight?: number;
    intentionWeight?: number;
    importanceWeight?: number;
    accessWeight?: number;
    creationRecencyWeight?: number;
    consolidationWeight?: number;
    namesWeight?: number;
    /** Weight of belonging to the context recall ran for (default 0.025). */
    sameContextWeight?: number;
    creationRecencyDecayDays?: number;
    useRecencyDecayDays?: number;
    /** Attach a per-signal `explanation` to each result (ranking unchanged). */
    explain?: boolean;
  } = {}
): MemoryCandidateWithIntention[] {
  const {
    similarityWeight = 0.30,
    intentionWeight = 0.25,
    importanceWeight = 0.15,
    accessWeight = 0.15,
    creationRecencyWeight = 0.10,
    consolidationWeight = 0.05,
    namesWeight = 0.2,
    sameContextWeight = 0.025,
    creationRecencyDecayDays = 30,
    useRecencyDecayDays = 14,
    explain = false,
  } = options;

  const now = new Date();
  const dayMs = 1000 * 60 * 60 * 24;

  const scoredCandidates = candidates.map(candidate => {
    const similarity = candidate.dist !== undefined ? Math.max(0, 1 - candidate.dist) : 0;
    const intention = candidate.intention;
    const importance = candidate.importanceScore ?? 0.5;

    // Creation recency — freshness from when the memory was formed.
    const daysSinceCreated = (now.getTime() - candidate.timestamp.getTime()) / dayMs;
    const creationRecency = Math.exp(-daysSinceCreated / creationRecencyDecayDays);

    // Decayed access — reinforcement (accessScore) modulated MULTIPLICATIVELY by
    // use-recency. Never-activated memories have no use-recency yet, so this term
    // is 0 and creationRecency carries them until their first activation.
    const access = candidate.accessScore ?? 0.5;
    const useRecency = candidate.lastActivatedAt
      ? Math.exp(-((now.getTime() - candidate.lastActivatedAt.getTime()) / dayMs) / useRecencyDecayDays)
      : 0;
    const decayedAccess = access * useRecency;

    // Consolidation — slow/durable floor.
    const consolidation = candidate.consolidationScore ?? 0.3;

    // Names — the rarest name the memory shares with the query (0 if none).
    const namesScore = candidate.namesScore ?? 0;

    // Same context — the memory belongs to the context recall ran for.
    const sameContext = candidate.sameContext ? 1 : 0;

    const combinedScore =
      (similarity * similarityWeight) +
      (intention * intentionWeight) +
      (importance * importanceWeight) +
      (decayedAccess * accessWeight) +
      (creationRecency * creationRecencyWeight) +
      (consolidation * consolidationWeight) +
      (namesScore * namesWeight) +
      (sameContext * sameContextWeight);

    if (!explain) return { ...candidate, combinedScore };

    const signal = (value: number, weight: number): RecallSignal => ({ value, weight, contribution: value * weight });
    const explanation: RecallExplanation = {
      score: combinedScore,
      signals: {
        similarity: signal(similarity, similarityWeight),
        intention: signal(intention, intentionWeight),
        importance: signal(importance, importanceWeight),
        decayedAccess: signal(decayedAccess, accessWeight),
        creationRecency: signal(creationRecency, creationRecencyWeight),
        consolidation: signal(consolidation, consolidationWeight),
        names: signal(namesScore, namesWeight),
        sameContext: signal(sameContext, sameContextWeight),
      },
      matched: candidate.matched ?? [],
      sameContext: candidate.sameContext,
      sharedNames: candidate.sharedNames ?? [],
      replacedEntryIds: [],
    };
    return { ...candidate, combinedScore, explanation };
  });

  return scoredCandidates
    .sort((a, b) => b.combinedScore - a.combinedScore)
    .map(({ combinedScore, ...candidate }) => candidate);
}

export async function searchWithIntention(
  userId: string,
  contextId: string,
  query: string,
  searchFilters: {
    contextId?: string | null;
    tagsAny?: string[];
    limit?: number;
  } = {},
  rerankOptions?: Parameters<typeof rerankWithIntention>[1],
  deps?: RecallDeps
): Promise<{
  results: MemoryCandidateWithIntention[];
  metadata: {
    totalCandidates: number;
    avgIntentionScore: number;
    topIntentionScore: number;
  };
}> {
  // Phase 5: embedding moved OUT of the store. The orchestration layer embeds the
  // query (injected EmbeddingProvider) and hands a VECTOR to store.searchSimilar;
  // the store never embeds. Both providers are required — the library ships no
  // default backend (the host injects them, e.g. via createComind).
  const embeddings = deps?.embeddings;
  const store = deps?.store;
  if (!embeddings) throw new Error('CoMind: an EmbeddingProvider must be injected (no default backend).');
  if (!store) throw new Error('CoMind: a MemoryStore must be injected (no default backend).');

  const vector = await embeddings.embedQuery(query);
  // Bucket C / P2: entries and artifacts are searched in parallel, then reranked
  // together so derived meaning competes with raw input on the same signals.
  const [hits, artifactHits] = await Promise.all([
    store.searchSimilar({
      vector,
      contextId: searchFilters.contextId,
      tagsAny: searchFilters.tagsAny,
      limit: searchFilters.limit,
      homeContextId: contextId,
    }),
    store.searchSimilarArtifacts({
      vector,
      contextId: searchFilters.contextId,
      tagsAny: searchFilters.tagsAny,
      limit: searchFilters.limit,
    }),
  ]);

  // Bucket A/B/C: carry each row's signals into the rerank — contextId (the
  // same-context boost), the embedding (closeness to goals), importance (for an
  // artifact, its confidence), the living-loop signals, and its names. Entries
  // and artifacts compete in one rerank.
  const fromEntry = (e: MemoryEntry, dist: number): MemoryCandidate => ({
    id: e.id,
    content: e.content,
    timestamp: e.timestamp,
    dist,
    contextId: e.contextId,
    tags: e.tags,
    importanceScore: e.importanceScore,
    accessScore: e.accessScore,
    consolidationScore: e.consolidationScore,
    lastActivatedAt: e.lastActivatedAt,
    embedding: e.embedding,
    names: e.names,
    kind: 'entry',
  });
  const fromArtifact = (a: MemoryArtifact, sourceEntryIds: string[], dist: number): MemoryCandidate => ({
    id: a.id,
    content: a.content,
    timestamp: a.createdAt,
    dist,
    contextId: a.contextId,
    tags: a.tags,
    importanceScore: a.confidence,
    accessScore: a.accessScore,
    consolidationScore: a.consolidationScore,
    lastActivatedAt: a.lastActivatedAt,
    embedding: a.embedding,
    names: a.names,
    kind: 'artifact',
    sourceEntryIds,
  });
  const candidates: MemoryCandidate[] = [
    ...hits.map((h) => fromEntry(h.entry, h.distance)),
    ...artifactHits.map((h) => fromArtifact(h.artifact, h.sourceEntryIds, h.distance)),
  ];

  // Names in the message (people, places, named things — known names and
  // aliases, plus words capitalised mid-sentence). Memories that mention one
  // join the pool even when the meaning search didn't fetch them, and a shared
  // name lifts a memory — a rare name more than a common one.
  const messageNames = findNamesInText(query, await store.listKnownNames());
  if (messageNames.length > 0) {
    const [byName, counts] = await Promise.all([
      store.searchByNames({ names: messageNames, contextId: searchFilters.contextId, limit: searchFilters.limit, homeContextId: contextId }),
      store.countNames(messageNames),
    ]);
    const seen = new Set(candidates.map((c) => c.id));
    const distanceOf = async (m: { content: string; embedding: number[] | null }) =>
      1 - cosine(vector, m.embedding?.length ? m.embedding : await embeddings.embed(m.content));
    for (const e of byName.entries) {
      if (!seen.has(e.id)) candidates.push(fromEntry(e, await distanceOf(e)));
    }
    for (const a of byName.artifacts) {
      if (!seen.has(a.artifact.id)) candidates.push(fromArtifact(a.artifact, a.sourceEntryIds, await distanceOf(a.artifact)));
    }
    for (const c of candidates) {
      const shared: NameQuery[] = messageNames.filter((n) => memoryMentions(c, n));
      if (shared.length === 0) continue;
      c.sharedNames = shared.map((n) => n.name);
      c.namesScore = Math.max(...shared.map((n) => nameRarity(counts.counts[n.name] ?? 0, counts.total)));
    }
  }

  // Relevance floor: a memory must be about the message before anything else
  // counts. Goals/values, recency and importance only REORDER what passes —
  // they can't pull in a memory that isn't about what was said. A shared name
  // is evidence it IS about it, so it passes. The number is model-specific (the
  // embedding provider declares it); an app can override.
  const floor = deps?.intention?.relevanceFloor ?? embeddings.relevanceFloor ?? 0;
  const relevant = candidates.filter(
    (c) => floor <= 0 || (c.sharedNames?.length ?? 0) > 0 || (c.dist !== undefined && 1 - c.dist >= floor)
  );

  const explain = rerankOptions?.explain ?? false;
  const candidatesWithIntention = await annotateWithIntention(
    contextId,
    relevant,
    { store, embeddings, settings: deps?.intention, cacheKey: userId },
    explain
  );

  const reranked = rerankWithIntention(candidatesWithIntention, rerankOptions);

  // Prefer-artifact dedup (decided 2026-06-27): when a distilled artifact and one
  // of its source entries both survive, the artifact takes the slot; the source
  // entry collapses under it (still reachable via provenance). Applied AFTER the
  // rerank so each row is scored on its own merits first.
  const supersededEntryIds = new Set(
    reranked
      .filter((c) => c.kind === 'artifact')
      .flatMap((c) => c.sourceEntryIds ?? [])
  );
  const rerankedResults = reranked.filter(
    (c) => c.kind === 'artifact' || !supersededEntryIds.has(c.id)
  );

  if (explain) {
    const survivingEntryIds = new Set(reranked.filter((c) => c.kind !== 'artifact').map((c) => c.id));
    for (const c of rerankedResults) {
      if (c.kind === 'artifact' && c.explanation) {
        c.explanation.replacedEntryIds = (c.sourceEntryIds ?? []).filter((id) => survivingEntryIds.has(id));
      }
    }
  }

  const intentionScores = candidatesWithIntention.map(c => c.intention);
  const avgIntentionScore = intentionScores.length > 0
    ? intentionScores.reduce((sum, score) => sum + score, 0) / intentionScores.length
    : 0;
  const topIntentionScore = Math.max(...intentionScores, 0);

  return {
    results: rerankedResults,
    metadata: { totalCandidates: candidatesWithIntention.length, avgIntentionScore, topIntentionScore }
  };
}

// Note: the Prisma-backed inspector helpers (getIntentionTerms / findRootContextId
// / extractTermsFromContext) were removed in the open-source carve. The standing
// intention lens is loaded Prisma-free through the injected store
// (loadGoverningItems → store.getRootContextId / store.getContext / store.listGoals).