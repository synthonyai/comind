/**
 * Reflection oracle — pins writing a reflection on a stretch of time (the model is scripted):
 *
 *   1. It reads every entry in the period, oldest first, from every context (home-only
 *      entries included), and nothing outside it.
 *   2. The host's `include` leaves entries out; `fullText` swaps in a memory's full text.
 *   3. Every active goal is in front of it, with its signs; the root's marked as overall.
 *   4. The host's instructions, period and extra sections are in the prompt.
 *   5. It runs as the `reflection` job, returns the note trimmed, and stores nothing.
 *
 * Usage: npm run characterize:reflection
 */

import { createComind, type LLMProvider, type LLMJob, type ChatMessage } from "@/lib/comind";
import { InMemoryMemoryStore } from "@/demo/inMemoryStore";
import { StubEmbeddings, makeChecker } from "@/characterization/stubs";

class ScriptedLLM implements LLMProvider {
  prompt = "";
  job = "";
  async generateStructured<T>(): Promise<T> {
    throw new Error("not used");
  }
  async *streamText(params: { job: LLMJob; system: string; messages: ChatMessage[] }): AsyncIterable<string> {
    this.job = params.job;
    this.prompt = params.messages[0]?.content ?? "";
    yield "  **Last week**\n";
    yield "- a note  \n";
  }
}

async function main() {
  const { check, checkTrue, report } = makeChecker("reflection");
  const store = new InMemoryMemoryStore();
  const embeddings = new StubEmbeddings();
  const root = await store.createContext({ name: "Life", isRoot: true });
  const health = await store.createContext({ name: "Health", parentId: root.id });
  const days = await store.createContext({ name: "Days", parentId: root.id });
  await store.createGoal({ contextId: root.id, title: "Be present", standing: true, signs: { negative: ["Planning the next thing mid-task"], positive: ["I gave one thing my full attention"] } });
  await store.createGoal({ contextId: health.id, title: "Work out every morning", standing: true });
  const add = async (contextId: string, content: string, when: string, extra: { homeOnly?: boolean; sourceType?: string } = {}) =>
    store.createMemoryEntry({ contextId, type: "NOTE", content, tags: [], homeOnly: extra.homeOnly, sourceType: extra.sourceType, timestamp: new Date(when), embedding: await embeddings.embed(content) });
  await add(health.id, "BEFORE: last Sunday's gym", "2026-11-22T20:00:00");
  const wed = await add(health.id, "WED: gym before work", "2026-11-25T08:00:00");
  await add(days.id, "MON: the whole daily note", "2026-11-23T21:00:00", { homeOnly: true });
  await add(health.id, "PIECE: a piece of Monday's note", "2026-11-23T21:00:00", { sourceType: "piece" });
  const talk = await add(health.id, "TALK: short summary", "2026-11-27T10:00:00");
  await add(health.id, "AFTER: next Monday", "2026-11-30T08:00:00");
  const before = (await store.listMemoryEntries({})).length;

  const llm = new ScriptedLLM();
  const comind = createComind({ userId: "demo", store, embeddings, llm });
  const r = await comind.writeReflection({
    from: new Date("2026-11-23T00:00:00"),
    to: new Date("2026-11-30T00:00:00"),
    period: "the week of Nov 23 – Nov 29",
    instructions: "SHAPE: current threads, then one question.",
    include: (e) => e.sourceType !== "piece",
    fullText: async (e) => (e.id === talk.id ? "Them: hi\nGuide: THE WHOLE CONVERSATION" : null),
    extra: [{ title: "Open threads", lines: ["- Visit planning"] }, { title: "Empty section", lines: [] }],
  });
  const p = llm.prompt;

  checkTrue("1. reads the period's entries", p.includes("WED: gym") && p.includes("MON: the whole daily note"));
  checkTrue("1. …not before or after it", !p.includes("BEFORE:") && !p.includes("AFTER:"));
  checkTrue("1. …oldest first", p.indexOf("MON:") < p.indexOf("WED:") && p.indexOf("WED:") < p.indexOf("THE WHOLE CONVERSATION"));
  check("1. …and returns which, oldest first", r.memoryIds.length, 3);
  check("1. …ending with the conversation", r.memoryIds[2], talk.id);
  checkTrue("1. each memory says its day and context", /### Wed, Nov 25 · Health/.test(p));
  checkTrue("2. include leaves pieces out", !p.includes("PIECE:"));
  checkTrue("2. fullText swaps in the whole conversation", p.includes("THE WHOLE CONVERSATION") && !p.includes("TALK: short summary"));
  checkTrue("3. root goals marked overall, with signs", p.includes("[overall] Be present (outranks, ongoing)") && p.includes("drifting: Planning the next thing mid-task") && p.includes("living: I gave one thing my full attention"));
  checkTrue("3. context goals named with their context", p.includes("[Health] Work out every morning (ongoing)"));
  check("3. goals read", r.goalsRead, 2);
  checkTrue("4. the host's instructions and period", p.includes("SHAPE: current threads") && p.includes("the week of Nov 23 – Nov 29"));
  checkTrue("4. extra sections, empty ones left out", p.includes("# Open threads\n- Visit planning") && !p.includes("Empty section"));
  check("5. runs as the reflection job", llm.job, "reflection");
  check("5. the note comes back trimmed", r.text, "**Last week**\n- a note");
  check("5. stores nothing", (await store.listMemoryEntries({})).length, before);
  void wed;
  report();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
