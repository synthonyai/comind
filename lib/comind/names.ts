// lib/comind/names.ts
//
// Names — the people, places and named things memories mention. Meaning-based
// recall blurs specifics: a long reflection about "Jennifer" can sit as close to
// a general essay as to the memories that actually name her. So names work
// alongside meaning:
//
//   • the mind lists each memory's names once (`nameMemories`, the `names` job),
//     in their main spelling, and keeps a known-names list with aliases
//     ("Jen" → "Jennifer");
//   • at recall, the names in the message are spotted without any model call:
//     known names and aliases it mentions, plus words capitalised mid-sentence
//     (a safety net for names the mind hasn't met yet);
//   • a memory shares a name when the name is in its list OR any spelling of it
//     is in its text (a safety net for memories not named yet), and a rare
//     shared name counts more than a common one.

import { z } from 'zod';
import type { LLMProvider, MemoryStore, NameQuery } from '@/lib/comind/providers';
import type { KnownName } from '@/lib/comind/types';

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whole-word, case-sensitive: does `text` contain `spelling`? */
export function mentions(text: string, spelling: string): boolean {
  if (!spelling.trim()) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(spelling)}(?![\\p{L}\\p{N}])`, 'u').test(text);
}

/** Does a memory mention the name — in its names list, or any spelling in its text? */
export function memoryMentions(memory: { content: string; names?: string[] }, name: NameQuery): boolean {
  if (memory.names?.some((n) => n === name.name || name.spellings.includes(n))) return true;
  return name.spellings.some((s) => mentions(memory.content, s));
}

// Capitalised words that aren't names by themselves (English for now).
const NOT_NAMES = new Set(`
I I'm I've I'd I'll OK Ok Mr Mrs Ms Dr
January February March April May June July August September October November December
Jan Feb Mar Apr Jun Jul Aug Sep Sept Oct Nov Dec
Monday Tuesday Wednesday Thursday Friday Saturday Sunday Mon Tue Tues Wed Thu Thurs Fri Sat Sun
`.split(/\s+/).filter(Boolean));

/**
 * The names a piece of text mentions: every known name (or alias) in it, plus
 * words capitalised mid-sentence that aren't known yet. A word that also
 * appears in lowercase in the same text is taken as an ordinary word.
 */
export function findNamesInText(text: string, known: KnownName[]): NameQuery[] {
  const found = new Map<string, NameQuery>();
  const knownSpellings = new Set<string>();
  for (const k of known) {
    const spellings = [k.name, ...k.aliases];
    spellings.forEach((s) => knownSpellings.add(s));
    if (spellings.some((s) => mentions(text, s))) found.set(k.name, { name: k.name, spellings });
  }

  const word = /(?<![\p{L}\p{N}'’])(\p{Lu}[\p{L}\p{N}]*(?:[-'’]\p{L}+)*)/gu;
  for (const m of text.matchAll(word)) {
    let w = m[1].replace(/['’]s$/u, ''); // "Jennifer's" → "Jennifer"
    if (w.length < 2 || NOT_NAMES.has(w) || knownSpellings.has(w) || found.has(w)) continue;
    // In a heading, ordinary words are capitalised too: only known names count there.
    const lineStart = text.lastIndexOf("\n", m.index) + 1;
    if (/^\s*#/u.test(text.slice(lineStart, m.index))) continue;
    // Sentence start (or the start of a line / list item / heading): capitalised anyway.
    const before = text.slice(0, m.index).replace(/[ \t"'“‘(\[*_>#-]+$/u, '');
    if (before === '' || /[.!?…:\n]$/u.test(before) || /(?:^|\n)\s*\d+[.)]$/u.test(before)) continue;
    // Also written in lowercase here → an ordinary word, capitalised for emphasis.
    if (w !== w.toUpperCase() && mentions(text, w.toLowerCase())) continue;
    w = w.trim();
    found.set(w, { name: w, spellings: [w] });
  }
  return [...found.values()];
}

/**
 * How much sharing this name counts, 0–1: 1 when few memories mention it,
 * falling towards 0 as more of them do (a name in every memory says nothing).
 */
export function nameRarity(count: number, total: number): number {
  if (total <= 1 || count <= 1) return 1;
  return Math.max(0, Math.min(1, Math.log(total / count) / Math.log(total)));
}

// ---------------------------------------------------------------------------
// Naming memories (the `names` job)
// ---------------------------------------------------------------------------

const NamesOutput = z.object({
  memories: z.array(
    z.object({
      index: z.number().int(),
      names: z.array(
        z.object({
          name: z.string(),
          aliases: z.array(z.string()).default([]),
        })
      ),
    })
  ),
});

/** Per call: up to this many memories, or this much text. */
const BATCH_MEMORIES = 12;
const BATCH_CHARS = 12000;
/** A memory longer than this is cut for naming (names usually show up early and often). */
const MAX_MEMORY_CHARS = 3000;

function buildNamesPrompt(memories: { content: string }[], known: KnownName[]): string {
  const knownLines = known.length
    ? known.map((k) => `- ${k.name}${k.aliases.length ? ` (also written: ${k.aliases.join(', ')})` : ''}`).join('\n')
    : '(none yet)';
  const items = memories.map((m, i) => `[${i + 1}]\n${m.content.slice(0, MAX_MEMORY_CHARS)}`).join('\n\n');
  return `List the names each memory below mentions: people, pets, places, organisations, products, projects — anything with a proper name.

Rules:
- Only proper names. Not general words, topics, feelings, roles ("my doctor"), dates or times.
- The person who wrote the memories ("I", "the person", "the user") is not a name.
- Give each name in its main spelling. If it is a name already known (below) or one of its other spellings, use the known main spelling.
- "aliases": other ways THIS memory writes the same name (a nickname, a short form, a different spelling). Empty if none.
- A memory with no names gets an empty list. Use the memory's number as "index".

Names already known:
${knownLines}

Memories:
${items}`;
}

/** Group memories into calls by count and size. */
function batches<T extends { content: string }>(items: T[]): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let chars = 0;
  for (const it of items) {
    const len = Math.min(it.content.length, MAX_MEMORY_CHARS);
    if (cur.length && (cur.length >= BATCH_MEMORIES || chars + len > BATCH_CHARS)) {
      out.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(it);
    chars += len;
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * List the names in the given memories with the `names` job and save them: each
 * memory's `names` (main spellings), and any new names / aliases in the
 * known-names list. Replaces a memory's earlier names. Returns how many memories
 * were named and the names found.
 */
export async function nameMemories(
  params: { entryIds?: string[]; artifactIds?: string[] },
  deps: { store: MemoryStore; llm: LLMProvider }
): Promise<{ named: number; names: string[] }> {
  const { store, llm } = deps;
  const [entries, artifacts] = await Promise.all([
    Promise.all((params.entryIds ?? []).map((id) => store.getMemoryEntry(id))),
    Promise.all((params.artifactIds ?? []).map((id) => store.getArtifact(id))),
  ]);
  const memories = [
    ...entries.flatMap((e) => (e ? [{ kind: 'entry' as const, id: e.id, content: e.content }] : [])),
    ...artifacts.flatMap((a) => (a ? [{ kind: 'artifact' as const, id: a.id, content: a.content }] : [])),
  ];
  if (memories.length === 0) return { named: 0, names: [] };

  const known = await store.listKnownNames();
  const found = new Set<string>();
  let named = 0;

  for (const batch of batches(memories)) {
    const out = await llm.generateStructured({
      job: 'names',
      prompt: buildNamesPrompt(batch, known),
      schema: NamesOutput,
    });

    // Any spelling of a known name → its main spelling.
    const canonical = new Map<string, string>();
    const canonicalLower = new Map<string, string>();
    for (const k of known) {
      for (const s of [k.name, ...k.aliases]) {
        canonical.set(s, k.name);
        canonicalLower.set(s.toLowerCase(), k.name);
      }
    }
    const updates = new Map<string, Set<string>>();

    await Promise.all(batch.map(async (memory, i) => {
      const result = out.memories.find((m) => m.index === i + 1);
      const names = new Set<string>();
      for (const n of result?.names ?? []) {
        const raw = n.name.trim();
        if (!raw) continue;
        const main = canonical.get(raw) ?? canonicalLower.get(raw.toLowerCase()) ?? raw;
        names.add(main);
        const aliases = updates.get(main) ?? new Set<string>();
        for (const a of n.aliases ?? []) if (a.trim() && a.trim() !== main) aliases.add(a.trim());
        if (raw !== main) aliases.add(raw);
        updates.set(main, aliases);
      }
      const list = [...names];
      if (memory.kind === 'entry') await store.updateMemoryEntry(memory.id, { names: list });
      else await store.setArtifactNames(memory.id, list);
      list.forEach((n) => found.add(n));
      named++;
    }));

    // Remember new names / aliases (the next batch sees them too).
    const changes: KnownName[] = [];
    for (const [name, aliases] of updates) {
      const k = known.find((x) => x.name === name);
      const fresh = [...aliases].filter((a) => !k?.aliases.includes(a));
      if (!k) {
        const entry = { name, aliases: fresh };
        known.push(entry);
        changes.push(entry);
      } else if (fresh.length) {
        k.aliases.push(...fresh);
        changes.push({ name, aliases: fresh });
      }
    }
    if (changes.length) await store.saveKnownNames(changes);
  }

  return { named, names: [...found] };
}
