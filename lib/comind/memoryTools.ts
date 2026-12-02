// lib/comind/memoryTools.ts
//
// Recollecting on purpose: tools a guide can use in the middle of a reply to look
// through memory itself, when what recall handed it isn't enough ("how did my
// month go?", "when did I last talk about X?", "how many times this week…?").
//
//   search_memories  by meaning, narrowed by context, dates, tags, entries/insights
//   list_memories    everything in a stretch of time (short previews), oldest first
//   read_memory      one memory in full
//
// These are deliberate lookups, so they reach every memory, home-only entries
// included (the automatic recall before a reply still leaves those to their
// home context). Each lookup is reported to the host as it starts (`onLookup`),
// with a plain label it can show ("Going through your memories from Nov 1 to
// Nov 30…"), and kept on the turn for inspection.

import { z } from 'zod';
import type { EmbeddingProvider, LLMTool, MemoryStore } from '@/lib/comind/providers';
import type { Context } from '@/lib/comind/types';

export interface MemoryToolOptions {
    /** How many lookups one reply may make (default 3). */
    maxLookups?: number;
    /** A line the tools' descriptions carry about the host's tags, e.g. `"felt" = how a day felt`. */
    tagHint?: string;
    /**
     * The full text of an entry for `read_memory`, when the host keeps more than
     * `content` (e.g. a whole conversation). Return null to use `content`.
     */
    fullText?: (entryId: string) => Promise<string | null>;
    /** Told when a lookup starts (show "Looking…"), and when it's done. */
    onLookup?: (lookup: Lookup) => void;
}

export interface Lookup {
    tool: 'search_memories' | 'list_memories' | 'read_memory';
    input: Record<string, unknown>;
    /** A plain sentence for the person: what the guide is looking through. */
    label: string;
    /** Set once it's done: how many memories came back, and how long it took. */
    found?: number;
    ms?: number;
    error?: string;
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'a date as YYYY-MM-DD');

const searchInput = z.object({
    query: z.string().min(1),
    context: z.string().optional(),
    from: day.optional(),
    to: day.optional(),
    tags: z.array(z.string()).optional(),
    kind: z.enum(['entries', 'insights', 'both']).optional(),
    limit: z.number().int().min(1).max(25).optional(),
});
const listInput = z.object({
    from: day,
    to: day,
    context: z.string().optional(),
    tags: z.array(z.string()).optional(),
    limit: z.number().int().min(1).max(100).optional(),
});
const readInput = z.object({ id: z.string().min(1) });

/** Most a list returns, and how much of each memory it shows. */
const LIST_DEFAULT = 60;
const PREVIEW = 220;
const READ_MAX = 15000;

const parseDay = (d: string) => {
    const [y, m, dd] = d.split('-').map(Number);
    return new Date(y, m - 1, dd);
};
const nextDay = (d: string) => {
    const x = parseDay(d);
    x.setDate(x.getDate() + 1);
    return x;
};
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const pretty = (d: string) => parseDay(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const oneLine = (s: string, n = PREVIEW) => {
    const t = s.replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** The tools, as the model sees them (context names listed so it can narrow by them). */
export function memoryToolSpecs(contexts: Context[], opts: MemoryToolOptions = {}): LLMTool[] {
    const names = contexts.map((c) => (c.isRoot ? `${c.name} (the root)` : c.name)).join(', ');
    const tagLine = opts.tagHint ? ` Tags: ${opts.tagHint}.` : '';
    const dateProps = {
        from: { type: 'string', description: 'First day, YYYY-MM-DD.' },
        to: { type: 'string', description: 'Last day (included), YYYY-MM-DD.' },
    };
    const contextProp = { type: 'string', description: `Only this context, by name. Contexts: ${names}.` };
    const tagsProp = { type: 'array', items: { type: 'string' }, description: `Only memories with any of these tags.${tagLine}` };
    return [
        {
            name: 'search_memories',
            description:
                'Search the memory by meaning, for things the memories above don\'t cover: a topic, a person, a moment. ' +
                'Narrow by context, dates or tags. Returns the closest memories (id, date, context, tags, a preview); ' +
                'read_memory gives one in full.',
            inputSchema: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'What to look for, in plain words.' },
                    context: contextProp,
                    ...dateProps,
                    tags: tagsProp,
                    kind: { type: 'string', enum: ['entries', 'insights', 'both'], description: 'Entries (what was written), insights (what was distilled from them), or both (default).' },
                    limit: { type: 'integer', minimum: 1, maximum: 25, description: 'How many (default 12).' },
                },
                required: ['query'],
                additionalProperties: false,
            },
        },
        {
            name: 'list_memories',
            description:
                'List every entry from a stretch of time, oldest first, as short previews: for questions about a ' +
                'period ("how did November go?", "how many gym days this month?"). Narrow by context or tags. ' +
                'read_memory gives one in full.',
            inputSchema: {
                type: 'object',
                properties: {
                    ...dateProps,
                    context: contextProp,
                    tags: tagsProp,
                    limit: { type: 'integer', minimum: 1, maximum: 100, description: `How many at most (default ${LIST_DEFAULT}).` },
                },
                required: ['from', 'to'],
                additionalProperties: false,
            },
        },
        {
            name: 'read_memory',
            description: 'Read one memory in full, by the id a search or list gave.',
            inputSchema: {
                type: 'object',
                properties: { id: { type: 'string', description: 'The memory\'s id.' } },
                required: ['id'],
                additionalProperties: false,
            },
        },
    ];
}

/** What the guide is told about its tools (added to the system prompt when they're on). */
export function memoryToolsNote(maxLookups: number, today: Date): string {
    return `# Looking things up
You can look through the memory yourself with search_memories, list_memories and read_memory (up to ${maxLookups} lookups in this reply). The memories above were picked for you automatically and are only part of it. When a question needs more — a whole period ("how did this month go?"), a count, a specific past moment, everything about a person — look it up before answering instead of guessing from what's above. When the memories above already answer it, just answer. Say briefly what you looked at if it helps; never invent what a lookup didn't show. Today is ${ymd(today)}.`;
}

/**
 * Runs the tools for one reply: validates the model's input, finds the context by
 * name, queries the store, and returns plain text for the model. Counts lookups;
 * past the limit it tells the model to answer with what it has.
 */
export function memoryToolRunner(
    deps: { store: MemoryStore; embeddings: EmbeddingProvider },
    contexts: Context[],
    opts: MemoryToolOptions = {},
): { run: (call: { name: string; input: unknown }) => Promise<string>; lookups: Lookup[] } {
    const max = opts.maxLookups ?? 3;
    const lookups: Lookup[] = [];
    const nameOf = new Map(contexts.map((c) => [c.id, c.name]));
    const byName = (name?: string) => {
        if (!name) return { id: undefined as string | undefined };
        const c = contexts.find((x) => x.name.toLowerCase() === name.trim().toLowerCase());
        if (!c) throw new Error(`No context named "${name}". Contexts: ${contexts.map((x) => x.name).join(', ')}.`);
        return { id: c.id, name: c.name };
    };
    const span = (from?: string, to?: string) => (from && to ? ` from ${pretty(from)} to ${pretty(to)}` : from ? ` since ${pretty(from)}` : to ? ` up to ${pretty(to)}` : '');
    const entryLine = (e: { id: string; timestamp: Date; contextId: string; tags: string[]; content: string }) =>
        `- [${e.id}] ${ymd(e.timestamp)} · ${nameOf.get(e.contextId) ?? '?'}${e.tags.length ? ` · ${e.tags.join(', ')}` : ''} · ${oneLine(e.content)}`;

    async function search(input: z.infer<typeof searchInput>): Promise<{ text: string; found: number }> {
        const ctx = byName(input.context);
        const limit = input.limit ?? 12;
        const vector = await deps.embeddings.embed(input.query);
        const q = {
            vector,
            contextId: ctx.id ?? null,
            tagsAny: input.tags,
            from: input.from ? parseDay(input.from) : undefined,
            to: input.to ? nextDay(input.to) : undefined,
            anyHome: true,
            limit,
        };
        const kind = input.kind ?? 'both';
        const [entries, artifacts] = await Promise.all([
            kind === 'insights' ? [] : deps.store.searchSimilar(q),
            kind === 'entries' || input.tags?.length ? [] : deps.store.searchSimilarArtifacts(q),
        ]);
        const rows = [
            ...entries.map((h) => ({ d: h.distance, line: entryLine(h.entry) })),
            ...artifacts.map((h) => ({
                d: h.distance,
                line: `- [${h.artifact.id}] ${ymd(h.artifact.createdAt)} · ${nameOf.get(h.artifact.contextId) ?? '?'} · insight (${h.artifact.type}) · ${oneLine(h.artifact.content)}`,
            })),
        ]
            .sort((a, b) => a.d - b.d)
            .slice(0, limit);
        return { text: rows.length ? rows.map((r) => r.line).join('\n') : 'Nothing found.', found: rows.length };
    }

    async function list(input: z.infer<typeof listInput>): Promise<{ text: string; found: number }> {
        const ctx = byName(input.context);
        const limit = input.limit ?? LIST_DEFAULT;
        const all = await deps.store.listMemoryEntries({
            contextId: ctx.id,
            tagsAny: input.tags,
            from: parseDay(input.from),
            to: nextDay(input.to),
            order: 'oldest',
        });
        const shown = all.slice(0, limit);
        const more = all.length > shown.length ? `\n(${all.length - shown.length} more not shown: narrow the dates, context or tags.)` : '';
        return { text: shown.length ? `${all.length} entries.\n${shown.map(entryLine).join('\n')}${more}` : 'No entries in that time.', found: all.length };
    }

    async function read(input: z.infer<typeof readInput>): Promise<{ text: string; found: number }> {
        const entry = await deps.store.getMemoryEntry(input.id);
        if (entry) {
            const full = (await opts.fullText?.(entry.id)) ?? entry.content;
            const body = full.length > READ_MAX ? `${full.slice(0, READ_MAX)}\n(cut off: ${full.length - READ_MAX} more characters)` : full;
            return { text: `${ymd(entry.timestamp)} · ${nameOf.get(entry.contextId) ?? '?'}${entry.tags.length ? ` · ${entry.tags.join(', ')}` : ''}\n\n${body}`, found: 1 };
        }
        const artifact = await deps.store.getArtifact(input.id);
        if (artifact) return { text: `${ymd(artifact.createdAt)} · ${nameOf.get(artifact.contextId) ?? '?'} · insight (${artifact.type})\n\n${artifact.content}`, found: 1 };
        return { text: `No memory with id ${input.id}.`, found: 0 };
    }

    async function run(call: { name: string; input: unknown }): Promise<string> {
        if (lookups.length >= max) return `No more lookups in this reply (the limit is ${max}). Answer with what you have, and say what you couldn't check.`;
        const started = Date.now();
        let lookup: Lookup;
        let work: () => Promise<{ text: string; found: number }>;
        try {
            if (call.name === 'search_memories') {
                const i = searchInput.parse(call.input);
                lookup = { tool: 'search_memories', input: i, label: `Searching your memories for “${oneLine(i.query, 60)}”${i.context ? ` in ${i.context}` : ''}${span(i.from, i.to)}` };
                work = () => search(i);
            } else if (call.name === 'list_memories') {
                const i = listInput.parse(call.input);
                lookup = { tool: 'list_memories', input: i, label: `Going through your memories${span(i.from, i.to)}${i.context ? ` in ${i.context}` : ''}` };
                work = () => list(i);
            } else if (call.name === 'read_memory') {
                const i = readInput.parse(call.input);
                lookup = { tool: 'read_memory', input: i, label: 'Reading one memory in full' };
                work = () => read(i);
            } else {
                return `Unknown tool ${call.name}.`;
            }
        } catch (err) {
            // Bad input (not counted as a lookup): the model can try again.
            return `That lookup's input wasn't valid: ${err instanceof z.ZodError ? err.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ') : String(err)}`;
        }
        lookups.push(lookup);
        opts.onLookup?.(lookup);
        try {
            const r = await work();
            lookup.found = r.found;
            lookup.ms = Date.now() - started;
            opts.onLookup?.(lookup);
            return r.text;
        } catch (err) {
            lookup.error = err instanceof Error ? err.message : String(err);
            lookup.ms = Date.now() - started;
            opts.onLookup?.(lookup);
            return `The lookup failed: ${lookup.error}`;
        }
    }

    return { run, lookups };
}
