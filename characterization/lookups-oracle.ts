/**
 * Memory-tools oracle — pins recollecting on purpose (the model is scripted):
 *
 *   1. With `memoryTools` and a provider that can use tools, the reply goes through
 *      `streamWithTools`: the three tools, the contexts named, a note in the system
 *      prompt with today's date and the lookup limit.
 *   2. list_memories: a stretch of time, oldest first, every context — home-only
 *      entries included — or one context / tag; days are inclusive.
 *   3. search_memories: by meaning, within dates; reaches home-only entries.
 *   4. read_memory: an entry in full (the host's fullText when it has one), or an insight.
 *   5. Bad input isn't counted; an unknown context names the real ones; past the
 *      limit the model is told to answer with what it has.
 *   6. Each lookup is reported as it starts and when it's done, with a plain label,
 *      and kept on the turn.
 *   7. Without `memoryTools`, or with a provider that can't use tools, the reply
 *      runs as before (streamText, no lookups).
 *
 * Usage: npm run characterize:lookups
 */

import { createComind, type LLMProvider, type LLMJob, type LLMTool, type Lookup } from "@/lib/comind";
import { InMemoryMemoryStore } from "@/demo/inMemoryStore";
import { StubEmbeddings, makeChecker } from "@/characterization/stubs";

type Call = { name: string; input: unknown };

/** Calls the scripted tools in order, keeps each result, then "answers". */
class ToolLLM implements LLMProvider {
  results: string[] = [];
  system = "";
  tools: LLMTool[] = [];
  maxRounds = 0;
  usedPlain = false;
  constructor(private readonly calls: Call[]) {}
  async generateStructured<T>(): Promise<T> {
    throw new Error("not used");
  }
  async *streamText(): AsyncIterable<string> {
    this.usedPlain = true;
    yield "plain reply";
  }
  async *streamWithTools(params: { job: LLMJob; system: string; tools: LLMTool[]; runTool: (c: Call) => Promise<string>; maxRounds: number }): AsyncIterable<string> {
    this.system = params.system;
    this.tools = params.tools;
    this.maxRounds = params.maxRounds;
    yield "Let me look. ";
    for (const c of this.calls) this.results.push(await params.runTool(c));
    yield "Done.";
  }
}

async function main() {
  const { check, checkTrue, report } = makeChecker("lookups");
  const store = new InMemoryMemoryStore();
  const embeddings = new StubEmbeddings();
  const root = await store.createContext({ name: "Life", isRoot: true });
  const health = await store.createContext({ name: "Health", parentId: root.id });
  const days = await store.createContext({ name: "Days", parentId: root.id });
  const add = async (contextId: string, content: string, when: string, extra: { tags?: string[]; homeOnly?: boolean } = {}) =>
    store.createMemoryEntry({ contextId, type: "NOTE", content, tags: extra.tags ?? [], homeOnly: extra.homeOnly, timestamp: new Date(`${when}T12:00:00`), embedding: await embeddings.embed(content) });
  const oct = await add(health.id, "Gym in October, legs day", "2026-10-30");
  const gym1 = await add(health.id, "Went to the gym before work", "2026-11-03", { tags: ["felt"] });
  const note = await add(days.id, "Daily note for Nov 10: gym, then a long walk with Dad", "2026-11-10", { homeOnly: true });
  const gym2 = await add(health.id, "Gym again, felt strong", "2026-11-30");
  const dec = await add(health.id, "December gym plan", "2026-12-01");
  const insight = await store.createArtifact({ contextId: health.id, type: "INSIGHT", content: "Mornings at the gym set up the whole day", confidence: 0.8, tags: [], embedding: await embeddings.embed("Mornings at the gym set up the whole day"), sourceEntryIds: [gym1.id] });

  const calls: Call[] = [
    { name: "list_memories", input: { from: "2026-11-01", to: "2026-11-30" } },
    { name: "list_memories", input: { from: "2026-11-01" } }, // bad: no `to`
    { name: "search_memories", input: { query: "gym", from: "2026-11-01", to: "2026-11-30", kind: "entries" } },
    { name: "read_memory", input: { id: note.id } },
    { name: "read_memory", input: { id: insight.id } }, // the 4th lookup: over the limit of 3
  ];
  const llm = new ToolLLM(calls);
  const seen: Lookup[] = [];
  const comind = createComind({ userId: "demo", store, embeddings, llm });
  const turn = await comind.reply(health.id, "How did November go at the gym?", {
    now: new Date("2026-12-02T09:00:00"),
    memoryTools: { maxLookups: 3, tagHint: '"felt" = how a day felt', fullText: async (id) => (id === note.id ? "THE WHOLE NOTE" : null), onLookup: (l) => seen.push({ ...l }) },
  });
  let text = "";
  for await (const c of turn.stream) text += c;

  check("with memoryTools, the reply goes through streamWithTools", [llm.usedPlain, text], [false, "Let me look. Done."]);
  check("…offering the three tools", llm.tools.map((t) => t.name), ["search_memories", "list_memories", "read_memory"]);
  checkTrue("…which name the contexts and the host's tags", JSON.stringify(llm.tools).includes("Health") && JSON.stringify(llm.tools).includes("Life (the root)") && JSON.stringify(llm.tools).includes('\\"felt\\" = how a day felt'));
  checkTrue("the system prompt tells the guide it can look things up, with today and the limit", llm.system.includes("# Looking things up") && llm.system.includes("up to 3 lookups") && llm.system.includes("Today is 2026-12-02"));
  checkTrue("…and the turn's recorded prompt is the one sent", turn.input.prompt.system === llm.system);
  check("the provider is told the limit", llm.maxRounds, 3);

  const [list, bad, search, read, over] = llm.results;
  checkTrue("list: November, every context, home-only included, oldest first", list.startsWith("3 entries.") && list.indexOf(gym1.id) < list.indexOf(note.id) && list.indexOf(note.id) < list.indexOf(gym2.id));
  checkTrue("…the last day counts; outside the dates doesn't", list.includes(gym2.id) && !list.includes(oct.id) && !list.includes(dec.id));
  checkTrue("…each line has the date, context and tags", list.includes(`[${gym1.id}] 2026-11-03 · Health · felt · Went to the gym`));
  checkTrue("bad input: the model is told what's wrong", bad.startsWith("That lookup's input wasn't valid") && bad.includes("to"));
  checkTrue("search: by meaning within the dates, home-only entries reached", search.includes(gym1.id) && search.includes(gym2.id) && search.includes(note.id) && !search.includes(oct.id) && !search.includes(dec.id));
  checkTrue("read: in full, through the host's fullText", read.includes("THE WHOLE NOTE") && read.startsWith("2026-11-10 · Days"));
  checkTrue("past the limit: answer with what you have", over.startsWith("No more lookups in this reply"));
  check("three lookups kept on the turn (bad input and the one over the limit don't count)", turn.lookups.map((l) => l.tool), ["list_memories", "search_memories", "read_memory"]);
  check("each is reported when it starts and when it's done", seen.map((l) => (l.found === undefined ? "start" : "done")), ["start", "done", "start", "done", "start", "done"]);
  check("…with a plain label", turn.lookups[0].label, "Going through your memories from Nov 1 to Nov 30");
  check("…and how many it found", turn.lookups.map((l) => l.found), [3, 3, 1]);

  // One context, a tag, an unknown context, an insight.
  const llm2 = new ToolLLM([
    { name: "list_memories", input: { from: "2026-11-01", to: "2026-11-30", context: "health", tags: ["felt"] } },
    { name: "search_memories", input: { query: "gym", context: "Gardening" } },
    { name: "read_memory", input: { id: insight.id } },
  ]);
  const t2 = await createComind({ userId: "demo", store, embeddings, llm: llm2 }).reply(health.id, "?", { memoryTools: {} });
  for await (const _ of t2.stream) { /* drain */ }
  checkTrue("list in one context (by name, any case) and tag", llm2.results[0].startsWith("1 entries.") && llm2.results[0].includes(gym1.id));
  checkTrue("an unknown context: the lookup says which contexts there are", llm2.results[1].includes('No context named "Gardening"') && llm2.results[1].includes("Health"));
  checkTrue("read an insight", llm2.results[2].includes("insight (INSIGHT)") && llm2.results[2].includes("Mornings at the gym"));
  check("the default limit is 3", llm2.maxRounds, 3);

  // Without tools.
  const llm3 = new ToolLLM([]);
  const t3 = await createComind({ userId: "demo", store, embeddings, llm: llm3 }).reply(health.id, "?", {});
  for await (const _ of t3.stream) { /* drain */ }
  check("without memoryTools: the usual reply, no lookups", [llm3.usedPlain, t3.lookups.length, t3.input.prompt.system.includes("Looking things up")], [true, 0, false]);
  const plain: LLMProvider = { generateStructured: llm3.generateStructured, streamText: () => llm3.streamText() };
  const t4 = await createComind({ userId: "demo", store, embeddings, llm: plain }).reply(health.id, "?", { memoryTools: {} });
  let t4text = "";
  for await (const c of t4.stream) t4text += c;
  check("a provider that can't use tools: the usual reply", [t4text, t4.lookups.length], ["plain reply", 0]);

  report();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
