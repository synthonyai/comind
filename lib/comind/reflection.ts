// lib/comind/reflection.ts
//
// A reflection on a stretch of time: the mind reads everything recorded in it
// (oldest first), with the person's active goals and their signs, and writes a
// note in the shape the host asks for. The host decides the period, the shape
// and tone (its instructions), what to leave out (e.g. pieces already covered by
// a whole), how to expand a memory to its full text (e.g. a conversation), and
// any extra material it has (open business, earlier findings), as titled lines.
//
// Nothing is stored here: the host keeps the note if it wants to (a kept note
// is itself a memory, so later reflections can read earlier ones).

import type { LLMProvider, MemoryStore } from '@/lib/comind/providers';
import type { MemoryEntry } from '@/lib/comind/types';

export interface ReflectionInput {
  /** The period: entries whose time is at or after `from` and before `to`. */
  from: Date;
  to: Date;
  /** The period in words, for the reading (e.g. "the week of Mon, Nov 23 – Sun, Nov 29"). */
  period: string;
  /** How to write it: shape, length, tone. The host's words. */
  instructions: string;
  /** Leave an entry out (default: keep all). */
  include?: (entry: MemoryEntry) => boolean;
  /** An entry's full text when it has more than its content (e.g. a whole conversation); null = use the content. */
  fullText?: (entry: MemoryEntry) => Promise<string | null>;
  /** Extra material, as titled sections of lines. */
  extra?: { title: string; lines: string[] }[];
  /** Cut each memory's text at this many characters (default 6000). */
  maxChars?: number;
}

export interface Reflection {
  text: string;
  /** The memories it read, oldest first. */
  memoryIds: string[];
  goalsRead: number;
}

const MAX_CHARS = 6000;

const day = (d: Date) => d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

/** The prompt, built from what was gathered (exported so a host can show or test it). */
export function reflectionPrompt(input: ReflectionInput, goals: string[], memories: string[]): string {
  const extra = (input.extra ?? [])
    .filter((s) => s.lines.length)
    .map((s) => `# ${s.title}\n${s.lines.join('\n')}`)
    .join('\n\n');
  return `You are writing a reflection on ${input.period} for a person, from what they recorded. You know
them through what they wrote.

# Their goals and principles (with the signs they gave, in their own words)
${goals.join('\n') || '(none)'}
${extra ? `\n${extra}\n` : ''}
# Everything they recorded in this period (oldest first)
${memories.join('\n\n') || '(nothing)'}

# How to write it
${input.instructions}

Always: never state as fact what isn't written; a plan is not a decision, and a decision is not done.`;
}

export async function writeReflection(
  input: ReflectionInput,
  deps: { store: MemoryStore; llm: LLMProvider },
): Promise<Reflection> {
  const { store, llm } = deps;
  const max = input.maxChars ?? MAX_CHARS;
  const contexts = await store.listContexts();
  const name = (id: string) => contexts.find((c) => c.id === id)?.name ?? '?';

  const entries = (await store.listMemoryEntries({ from: input.from, to: input.to, order: 'oldest' })).filter(
    (e) => !input.include || input.include(e),
  );
  const memories = await Promise.all(
    entries.map(async (e) => {
      const body = (input.fullText && (await input.fullText(e))) || e.content;
      const head = [day(e.timestamp), name(e.contextId), ...(e.tags.length ? [e.tags.join(', ')] : [])].join(' · ');
      return `### ${head}\n${body.length > max ? `${body.slice(0, max)}…` : body}`;
    }),
  );

  const goalLines: string[] = [];
  for (const c of contexts) {
    for (const g of await store.listGoals({ contextId: c.id, status: 'ACTIVE' })) {
      const signs = [...g.signs.positive.map((s) => `  living: ${s}`), ...g.signs.negative.map((s) => `  drifting: ${s}`)];
      const marks = [c.isRoot || g.outranks ? 'outranks' : null, g.standing ? 'ongoing' : null].filter(Boolean).join(', ');
      goalLines.push(`- [${c.isRoot ? 'overall' : c.name}] ${g.title}${marks ? ` (${marks})` : ''}${signs.length ? `\n${signs.join('\n')}` : ''}`);
    }
  }

  let text = '';
  for await (const chunk of llm.streamText({
    job: 'reflection',
    system: 'You write a reflection on a period of a person\'s life from what they recorded.',
    messages: [{ role: 'user', content: reflectionPrompt(input, goalLines, memories) }],
  }))
    text += chunk;
  return { text: text.trim(), memoryIds: entries.map((e) => e.id), goalsRead: goalLines.length };
}
