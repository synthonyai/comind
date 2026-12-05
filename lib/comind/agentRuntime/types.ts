import type { RoutineProgress, RoutineState } from '@/lib/comind/routines';
import type { Lookup, MemoryToolOptions } from '@/lib/comind/memoryTools';
import type { LLMTool } from '@/lib/comind/providers';
// lib/comind/agentRuntime/types.ts
import { z } from 'zod';
import type { AttributionType, GoverningItem } from '@/lib/comind/types';
import type { ChatMessage } from '@/lib/comind/providers';
import type { RecallExplanation } from '@/lib/comind/intentions';

/** The seven first-class artifact types (mirrors the schema's `MemoryArtifactType`). */
export const artifactTypeEnum = z.enum([
    'DECISION', 'INSIGHT', 'FACT', 'TASK', 'QUESTION', 'CONSTRAINT', 'SUMMARY',
]);

/**
 * Structured output of the `extraction` job — the memory critic. It reads an
 * exchange AFTER the reply and distils its durable meaning.
 */
export const extractionSchema = z.object({
    // 0..n typed artifacts the critic chooses to derive. An empty array means
    // "nothing genuinely new emerged".
    artifacts: z.array(z.object({
        type: artifactTypeEnum,
        content: z.string(),
        title: z.string().optional(),
        confidence: z.number().min(0).max(1).optional(),
        tags: z.array(z.string()).optional(),
        // Which entries (by [ID:…]) this artifact derives from. Omitted → falls
        // back to the turn's focus entries, else all recalled entries.
        sourceEntryIds: z.array(z.string()).optional(),
        // Which goal(s) this artifact serves (by goal id shown in the prompt),
        // how strongly, and why — feeds goal-health. Invalid ids are dropped.
        goalLinks: z.array(z.object({
            goalId: z.string(),
            strength: z.number().min(0).max(1).optional(),
            rationale: z.string().optional(),
        })).optional(),
    })).default([]),
    // Which recalled memories (entries or reflections, by [ID:…]) the guide's reply
    // actually drew on. Only these are reinforced — recall alone is not use.
    usedMemoryIds: z.array(z.string()).default([]),
    updatesToRecalledMemories: z.array(z.object({
        id: z.string(),
        newImportanceScore: z.number().min(0).max(1),
    })).optional(),
    // Where this conversation left off (unfinished business, what comes next). Saved
    // as the context's carryover SUMMARY, given to the next reply here. Empty: no carryover.
    leftOff: z.string().optional(),
});

/** The validated output of the `extraction` job. */
export type ExtractionOutput = z.infer<typeof extractionSchema>;

/** Options for a guide turn (`reply` / `runAgent`). */
export interface TurnOptions {
    /** The conversation so far, oldest first, NOT including the new message. */
    history?: ChatMessage[];
    /**
     * Entries this turn is about (e.g. a note the person just wrote and is now
     * discussing). They are kept out of recall and recent context — they are
     * already in the conversation — and are the default sources for anything
     * extraction derives.
     */
    focusEntryIds?: string[];
    /** Token budget for the recall-driven memory blocks (default 4000). */
    tokenBudget?: number;
    /** Give the guide where the last conversation here left off (default true). */
    carryover?: boolean;
    /**
     * How many of this context's most recent entries the guide sees, beside
     * recall (default 5). 0 leaves them out, e.g. when the host already gives
     * the guide those entries another way.
     */
    recentLimit?: number;
    /**
     * The host application's standing instructions for the guide — its house
     * rules (tone, how to raise a clash, what never to do). Shown before the
     * governing frames, apart from what the person set in their contexts.
     */
    instructions?: string[];
    /**
     * Host instructions placed at the very end of the system prompt, after the
     * memory and the tool notes — the last thing the guide reads before the
     * conversation. For what must be followed closely (a routine, a checklist).
     */
    finalInstructions?: string[];
    /**
     * The moment of the turn (default: now), shown to the guide as today's date
     * so it can tell what's current from what's past.
     */
    now?: Date;
    /** IANA time zone for that date, e.g. "Europe/Istanbul" (default: the server's). */
    timeZone?: string;
    /**
     * Let the guide look through memory itself mid-reply (the memory tools:
     * search, list a period, read one in full). Needs an LLM provider with
     * `streamWithTools`; without one the reply runs as usual.
     */
    memoryTools?: MemoryToolOptions;
    /**
     * The host's own tools for this reply, beside the memory tools: things the
     * host owns and the guide may read or change (files, other apps, ...). The
     * library passes each call through to `run` untouched. Needs an LLM provider
     * with `streamWithTools`; without one the reply runs as usual.
     */
    hostTools?: HostTools;
}

/** Tools the host gives the guide for one reply (`TurnOptions.hostTools`). */
export interface HostTools {
    tools: LLMTool[];
    /** Runs one call and returns plain text for the model (an error message is fine). */
    run: (call: { name: string; input: unknown }) => Promise<string>;
    /** What the guide should know about these tools; added to its instructions. */
    note?: string;
    /** How many rounds of these calls one reply may make (default 4), on top of the memory lookups. */
    maxRounds?: number;
}

/** A goal as the guide saw it. `supports` holds the titles of the goals it supports. */
export interface LensGoal {
    id: string;
    title: string;
    status: string;
    weight: number;
    outranks: boolean;
    standing: boolean;
    signs: { positive: string[]; negative: string[] };
    supports: { id: string; title: string }[];
}

/** A governing item as the guide saw it. */
export type LensItem = Pick<GoverningItem, 'id' | 'text' | 'priority' | 'outranks'>;

/** The governing lens of one frame, as shown to the guide. Lists: outranking first, then by priority. */
export interface FrameLens {
    seedIntent: string | null;
    directives: LensItem[];
    watchWords: LensItem[];
    /** Goals with status ACTIVE, outranking first, then highest weight. */
    activeGoals: LensGoal[];
}

/**
 * The governing lens a turn was weighted against (inspectability). `root` is
 * the root context's lens — it applies in every context and comes first; null
 * when there is no root or the turn's context IS the root.
 */
export interface TurnLens extends FrameLens {
    root: (FrameLens & { contextId: string }) | null;
    /** Lenses inherited from the contexts between the root and this one, farthest first. */
    inherited: (FrameLens & { contextId: string; name: string | null })[];
}

/** A memory entry as the guide saw it. */
export interface SeenEntry {
    id: string;
    content: string;
    timestamp: Date;
    /** Intention-rerank score (0 for recent-context entries, which aren't ranked). */
    intention: number;
    confidence: number;
    attribution: AttributionType;
    /** Why it was recalled (score, signals, governing items that boosted it). */
    why?: RecallExplanation;
}

/** A recalled derived artifact as the guide saw it. */
export interface SeenArtifact {
    id: string;
    type: string;
    content: string;
    createdAt: Date;
    intention: number;
    confidence: number;
    why?: RecallExplanation;
}

/**
 * Everything the guide was given for one turn — the exact prompt plus the
 * memory that went into it. Returned by `reply` (so a host can show "what the
 * guide saw") and passed back to `extract`. Plain data: safe to store or log.
 */
export interface GuideInput {
    contextId: string;
    message: string;
    history: ChatMessage[];
    /** The entries this turn is about (`focusEntryIds`), kept out of recall. */
    focus: SeenEntry[];
    /** The exact system prompt and messages sent to the model. */
    prompt: { system: string; messages: ChatMessage[] };
    lens: TurnLens;
    /**
     * Promoted memories from the root, the contexts this one sits in, and this
     * context — always given to the guide, whatever the message (not recalled).
     */
    standing: SeenArtifact[];
    /** Recalled by meaning + intention (after the token budget). */
    recalled: { entries: SeenEntry[]; artifacts: SeenArtifact[] };
    /** The most recent entries in this context (after the token budget). */
    recent: SeenEntry[];
    /** Where the last conversation in this context left off (its carryover SUMMARY), or null. */
    carryover?: SeenArtifact | null;
    /**
     * When the turn happened (and in which time zone), so extraction dates what
     * it saves against the exchange's day, even when it runs later. A Date, or
     * its ISO string once the input has been stored as JSON.
     */
    when?: { now: Date | string; timeZone?: string };
}

/** A guide reply in progress: what it was given, and the streamed text. */
export interface ReplyTurn {
    input: GuideInput;
    /** The reply, chunk by chunk. Consume it once. */
    stream: AsyncIterable<string>;
    /** The memory-tool lookups the guide made, filled in as the stream runs (empty without `memoryTools`). */
    lookups: Lookup[];
    /**
     * Where the routine run in progress stands — read it after the stream ends.
     * `changed`: this reply started a routine or checked off a step. Null
     * progress when no routine is running here.
     */
    routine: () => { progress: RoutineProgress | null; changed: boolean };
}

/** What `extract` derived and wrote back. */
export interface ExtractionResult {
    artifacts: {
        id: string;
        type: string;
        title?: string;
        preview: string;
        /** Provenance: the source entries this artifact derived from. */
        sourceEntryIds: string[];
        /** Goal-health links the critic requested (invalid ids are dropped on write). */
        goalLinks: { goalId: string; strength?: number; rationale?: string }[];
    }[];
    memoryUpdates: { id: string; newImportanceScore: number }[];
    /** Recalled memories the reply drew on, and so were reinforced (the living loop). */
    activated: { entryIds: string[]; artifactIds: string[] };
    /** The "where we left off" SUMMARY this extraction saved, or null when the critic gave none. */
    carryover: { id: string; preview: string } | null;
}

/**
 * The decision trace of a full turn (`runAgent`): WHAT memory shaped the reply
 * (recalled), WHAT extraction concluded and saved (produced), and WHICH memories
 * were reinforced (activated).
 */
export interface DecisionTrace {
    lens: TurnLens;
    /**
     * What surfaced into the prompt. Raw entries carry `attribution` (was it
     * TOLD this or did it FIGURE IT OUT); derived artifacts are inferred by
     * construction.
     */
    recalled: {
        entries: { id: string; preview: string; intention: number; confidence: number; attribution: AttributionType }[];
        artifacts: { id: string; type: string; preview: string; intention: number; confidence: number }[];
    };
    produced: ExtractionResult;
    /** Operational-signal reinforcement (the living loop): only what the reply drew on. */
    activated: { entryIds: string[]; artifactIds: string[] };
}

export interface RunAgentResult {
    response: string;
    trace: DecisionTrace;
    input: GuideInput;
}

// ---------------------------------------------------------------------------
// Internal: the assembled data a turn's prompts are built from.
// ---------------------------------------------------------------------------

/** One frame's governing data, as the prompt needs it. */
export interface FrameData {
    agentProfile: {
        name: string;
        description: string;
        directives: LensItem[];
    } | null;
    context: {
        seedIntent: string | null;
        whyItMatters: string | null;
        description: string | null;
        summary: string | null;
        direction: string | null;
        themes: string[];
        constraints: string[];
        assumptions: string[];
        watchWords: LensItem[];
    } | null;
    goals: LensGoal[];
}

/** The structured data a guide turn is assembled from (internal). */
export interface AgentContextData extends FrameData {
    /** The root context's frame — applies everywhere. Null when none / this IS the root. */
    root: (FrameData & { contextId: string }) | null;
    /**
     * Frames inherited from the contexts between the root and this one (its
     * ancestors), farthest first — their goals and watch words apply here too.
     */
    inherited: (FrameData & { contextId: string; name: string | null })[];
    intentionWeighted: SeenEntry[];
    recentContext: SeenEntry[];
    artifacts: SeenArtifact[];
    /** Promoted memories from the root, inherited contexts and this one — always present. */
    standing: SeenArtifact[];
    /** Where the last conversation in this context left off (newest carryover SUMMARY), or null. */
    carryover: SeenArtifact | null;
    /** The entries this turn is about (kept out of recall; shown to extraction). */
    focusEntries: SeenEntry[];
    /** The routines that apply here, which can start now, and the run in progress. */
    routines: RoutineState;
}
