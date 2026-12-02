// lib/comind/coherence.ts
//
// The coherence check: does what happened line up with what the person said they
// want? Given some text, in parts (one note, or a whole day's pieces, so a plan and
// what actually happened are read together), and the contexts whose goals apply
// (the root's always do), it returns what it saw:
//
//   - drift: a goal's drifting sign showing in the text (quoted), or, for a goal
//     with no drifting signs, a clear and direct conflict with the goal itself
//   - living: a goal's living sign showing in the text
//
// Each finding points to the part it's about, quotes the person's words as
// evidence, and has a strength. Signs are the main evidence (they're concrete);
// watch words are only hints, never findings of their own. Root goals and goals
// marked `outranks` are never weaker than medium when they drift.
//
// Nothing is stored here: the host decides what to keep and what to show.

import { z } from 'zod';
import type { LLMProvider, MemoryStore } from '@/lib/comind/providers';
import type { Goal } from '@/lib/comind/types';

export type CoherenceStrength = 'low' | 'medium' | 'high';

export interface CoherenceInput {
  /** What to check, in parts; each finding points to one. A single text is one part. */
  parts: { id: string; text: string }[];
  /** Contexts whose goals apply (the root's always do). */
  contextIds: string[];
  /** When it happened, in words (e.g. "2026-11-30"), to help the reading. Optional. */
  when?: string;
}

export interface CoherenceFinding {
  kind: 'drift' | 'living';
  /** The part it's about; null when it's about the whole. */
  partId: string | null;
  goalId: string;
  goalTitle: string;
  contextId: string;
  /** The sign it matches, word for word; null for a clear conflict with a goal that has no drifting signs. */
  sign: string | null;
  /** The person's own words that show it. */
  evidence: string;
  /** One short sentence: why this counts. */
  why: string;
  strength: CoherenceStrength;
  /** The goal outranks the rest (root or marked `outranks`). */
  outranks: boolean;
}

export interface CoherenceResult {
  findings: CoherenceFinding[];
  /** How many goals it was checked against. */
  goalsChecked: number;
}

const outSchema = z.object({
  findings: z.array(
    z.object({
      kind: z.enum(['drift', 'living']),
      part: z.number().nullable(),
      goal: z.number(),
      sign: z.number().nullable(),
      evidence: z.string(),
      why: z.string(),
      strength: z.enum(['low', 'medium', 'high']),
    }),
  ),
});

type Listed = { goal: Goal; contextName: string; outranks: boolean; watchWords: string[] };

async function goalsFor(store: MemoryStore, contextIds: string[]): Promise<Listed[]> {
  const rootId = await store.getRootContextId();
  const ids = [...new Set([...(rootId ? [rootId] : []), ...contextIds])];
  const out: Listed[] = [];
  for (const id of ids) {
    const [context, goals] = await Promise.all([store.getContext(id), store.listGoals({ contextId: id, status: 'ACTIVE' })]);
    if (!context) continue;
    const watchWords = (context.watchWords ?? []).map((w) => w.text);
    for (const goal of goals) out.push({ goal, contextName: context.name, outranks: id === rootId || goal.outranks, watchWords });
  }
  return out;
}

/** The most "living" findings one check reports (the clearest; 2026-12-02 test run: more read as stretched). */
export const MAX_LIVING = 2;

const RANK: Record<CoherenceStrength, number> = { high: 0, medium: 1, low: 2 };

export function coherencePrompt(input: CoherenceInput, listed: Listed[]): string {
  const goals = listed
    .map((l, gi) => {
      const g = l.goal;
      const drift = g.signs.negative.map((s, si) => `     drifting sign ${si}: ${s}`).join('\n');
      const live = g.signs.positive.map((s, si) => `     living sign ${si}: ${s}`).join('\n');
      return [
        `G${gi} [${l.contextName}${l.outranks ? ', outranks' : ''}] ${g.title}`,
        drift || '     (no drifting signs: only a clear, direct conflict with the goal itself counts)',
        live,
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');
  const hints = [...new Set(listed.flatMap((l) => l.watchWords))];
  const parts = input.parts.map((p, i) => `P${i}:\n${p.text}`).join('\n\n');
  return `You check whether what a person wrote lines up with what they said they want. You are
careful and kind: you report only what their own words show, never guesses.

# Their goals and principles, with signs in their own words
${goals}
${hints.length ? `\n# Watch words (hints only: they point you to a sign; never a finding of their own)\n${hints.join(', ')}\n` : ''}
# What they wrote${input.when ? ` (${input.when})` : ''}
${parts}

# What to report
- drift: a drifting sign shows in what they wrote. Give the goal (its G number), the sign's
  number, and the words that show it. For a goal with no drifting signs, report only a clear,
  direct conflict (e.g. "skipped the workout" against "work out every morning"); then sign = null.
- living: a living sign clearly shows in what they wrote. Same fields. Only a plain, direct match:
  the words do what the sign says, not something loosely related or a stretch of its theme. At most
  ${MAX_LIVING} in all; pick the clearest.
- part: the P number the words come from (null only if it needs several parts together, e.g. a
  plan in one part and what happened in another).
- evidence: their words, copied exactly (short).
- why: one plain sentence.
- strength: how clearly and how much it shows. low = a passing hint, medium = clearly there,
  high = clearly there and weighty (repeated, or a big departure). For a living sign, how clearly.

# Rules
- Only what the words show. Something not mentioned is not evidence ("didn't write about the gym"
  is not "skipped the gym"). A plan alone is not a drift; a plan that clearly didn't happen can be.
- One finding per goal and part at most; pick the sign that fits best.
- Feelings and struggles are human, not failures: report a drift only when it matches a sign or
  clearly works against a goal, and say it plainly, without judging.
- Nothing fits → an empty list. Most days have few findings.`;
}

export async function checkCoherence(
  input: CoherenceInput,
  deps: { store: MemoryStore; llm: LLMProvider },
): Promise<CoherenceResult> {
  const parts = input.parts.filter((p) => p.text.trim());
  const listed = await goalsFor(deps.store, input.contextIds);
  if (parts.length === 0 || listed.length === 0) return { findings: [], goalsChecked: listed.length };

  const out = (await deps.llm.generateStructured({
    job: 'coherence',
    prompt: coherencePrompt({ ...input, parts }, listed),
    schema: outSchema,
    temperature: 0.2,
  })) as z.infer<typeof outSchema>;

  const findings: CoherenceFinding[] = [];
  for (const f of out.findings) {
    const l = listed[f.goal];
    if (!l) continue; // a goal number that wasn't listed
    const signs = f.kind === 'drift' ? l.goal.signs.negative : l.goal.signs.positive;
    const sign = f.sign !== null && f.sign >= 0 && f.sign < signs.length ? signs[f.sign] : null;
    if (f.kind === 'living' && sign === null) continue; // living needs a sign
    if (f.kind === 'drift' && sign === null && l.goal.signs.negative.length > 0 && f.sign !== null) continue; // a sign number that doesn't exist
    const partId = f.part !== null && f.part >= 0 && f.part < parts.length ? parts[f.part].id : null;
    const strength: CoherenceStrength = f.kind === 'drift' && l.outranks && f.strength === 'low' ? 'medium' : f.strength;
    findings.push({
      kind: f.kind,
      partId,
      goalId: l.goal.id,
      goalTitle: l.goal.title,
      contextId: l.goal.contextId,
      sign,
      evidence: f.evidence.trim(),
      why: f.why.trim(),
      strength,
      outranks: l.outranks,
    });
  }
  // Living findings: the clearest few only.
  const living = findings.filter((f) => f.kind === 'living').sort((a, b) => RANK[a.strength] - RANK[b.strength]).slice(0, MAX_LIVING);
  return { findings: findings.filter((f) => f.kind === 'drift' || living.includes(f)), goalsChecked: listed.length };
}
