/**
 * Recall characterization (Bucket A/B/C — the intention-weighted rerank)
 * --------------------------------------------------------------------------
 * The crown-jewel behavior: recall is NOT raw nearest-neighbor. Memories are
 * retrieved by similarity, then RE-RANKED by alignment with the agent's standing
 * intention (seed intent, goals, directives, watch words), and derived artifacts
 * SUPERSEDE the raw entries they distilled (prefer-artifact dedup). This pins
 * those invariants through the only surface that still exposes recall in the
 * open-source library: `runAgent`'s decision trace (`trace.recalled`).
 *
 * NOTE — this is a REWRITE, not a port. The private `recall-oracle.ts` is a
 * golden-JSON snapshot over three functions the open-source carve removed
 * (`retrieveMemory`, `recallForContext`, `getIntentionTerms` — thin Prisma-coupled
 * wrappers over the surviving `searchWithIntention` engine). The engine is intact
 * and on the live runAgent path; we assert its observable invariants here instead
 * of freezing exact scores (which were HuggingFace-embedding-specific anyway).
 *
 * Deterministic: hashed stub embedder + a critic that produces nothing (so recall
 * is observed clean). Usage: npm run characterize:recall
 */

import { createComind, DEFAULT_KIND_WEIGHTS } from "@/lib/comind";
import { InMemoryMemoryStore } from "@/demo/inMemoryStore";
import { StubEmbeddings, StubLLM, makeChecker, type StubTurn } from "@/characterization/stubs";

// A small, coherent world where intention reranking should visibly reorder
// results vs. raw similarity. Indices 0/5/1/3 align with the intent/goals/watch
// words; 2 and 4 are off-topic distractors that should sink.
const MEMORIES = [
  { content: "Decided the MemoryStore interface should own similarity search so any database can plug in.", tags: ["storage", "decision"], aligned: true },
  { content: "The reference journaling app must keep working throughout the extraction.", tags: ["app", "constraint"], aligned: true },
  { content: "Bought groceries and went for a run this morning.", tags: ["personal"], aligned: false },
  { content: "The deadline for the v0.1 boundary work is the end of the quarter.", tags: ["deadline"], aligned: true },
  { content: "Read a book about Roman history over the weekend.", tags: ["personal"], aligned: false },
  { content: "The CLI demo should use an in-memory store to prove extraction works without Prisma.", tags: ["demo", "storage"], aligned: true },
];
const QUERY = "What did we decide about the storage abstraction and the library boundary?";

const NULL_CRITIC: StubTurn = {
  response: "STUB",
  memoryCritic: { artifacts: [], usedMemoryIds: [], updatesToRecalledMemories: [] },
};

async function seedWorld(store: InMemoryMemoryStore, embeddings: StubEmbeddings) {
  const ctx = await store.createContext({
    name: "Characterization Context",
    seedIntent: "Ship CoMind v0.1 as an embeddable cognitive layer other developers can plug in.",
    watchWords: ["deadline", "boundary"],
  });
  await store.createAgentProfile({
    homeContextId: ctx.id,
    description: "Characterization agent",
    directives: ["prioritize the storage abstraction", "keep the reference app working"],
  });
  await store.createGoal({ contextId: ctx.id, title: "Extract the lib/comind library boundary", weight: 0.9 });
  await store.createGoal({ contextId: ctx.id, title: "Build the CLI demo with an in-memory store", weight: 0.6 });
  await store.createGoal({ contextId: ctx.id, title: "clarity", standing: true });
  await store.createGoal({ contextId: ctx.id, title: "developer-trust", standing: true });

  const entryIds: string[] = [];
  for (const m of MEMORIES) {
    const e = await store.createMemoryEntry({
      contextId: ctx.id,
      type: "NOTE",
      content: m.content,
      tags: m.tags,
      embedding: await embeddings.embed(m.content),
    });
    entryIds.push(e.id);
  }
  return { ctx, entryIds };
}

async function main() {
  const { check, checkTrue, report } = makeChecker("recall");

  // === Part A — intention rerank sinks the distractors ======================
  {
    const store = new InMemoryMemoryStore();
    const embeddings = new StubEmbeddings();
    const { ctx, entryIds } = await seedWorld(store, embeddings);
    const comind = createComind({ userId: "demo", store, embeddings, llm: new StubLLM(NULL_CRITIC) });

    const { trace } = await comind.runAgent(ctx.id, QUERY);
    const recalled = trace.recalled.entries;
    const indexOfEntry = (id: string) => entryIds.indexOf(id);

    // rank position (0 = top of recall) keyed by fixture index; -1 if not recalled
    const rankByFixtureIdx = new Map<number, number>();
    recalled.forEach((e, pos) => rankByFixtureIdx.set(indexOfEntry(e.id), pos));

    console.log("[recall] Part A — recalled order (fixture idx → rank):");
    recalled.forEach((e, pos) =>
      console.log(`    #${pos}  idx ${indexOfEntry(e.id)}  intention ${e.intention.toFixed(3)}  "${e.preview.slice(0, 48)}…"`),
    );

    const alignedRanks = [...rankByFixtureIdx.entries()].filter(([i]) => MEMORIES[i].aligned).map(([, r]) => r);
    const distractorRanks = [...rankByFixtureIdx.entries()].filter(([i]) => !MEMORIES[i].aligned).map(([, r]) => r);

    checkTrue("the storage-decision memory (idx 0) is recalled", rankByFixtureIdx.has(0));
    checkTrue("at least one aligned memory surfaced", alignedRanks.length > 0);
    // The invariant: every recalled distractor ranks below every recalled aligned
    // memory (raw similarity would interleave them; intention pushes them down).
    const worstAligned = alignedRanks.length ? Math.max(...alignedRanks) : -1;
    const bestDistractor = distractorRanks.length ? Math.min(...distractorRanks) : Infinity;
    checkTrue(
      "every aligned memory outranks every distractor",
      worstAligned < bestDistractor,
      { worstAlignedRank: worstAligned, bestDistractorRank: bestDistractor },
    );
  }

  // === Part B — a derived artifact supersedes its source entry ==============
  {
    const store = new InMemoryMemoryStore();
    const embeddings = new StubEmbeddings();
    const { ctx, entryIds } = await seedWorld(store, embeddings);

    // Distill memory[0] into a DECISION artifact, embedded + linked to its source.
    const artifactContent =
      "Decision: the storage layer is abstracted behind a MemoryStore interface so any database backend can plug in.";
    const artifact = await store.createArtifact({
      contextId: ctx.id,
      type: "DECISION",
      content: artifactContent,
      tags: ["storage", "decision", "boundary"],
      confidence: 0.85,
      embedding: await embeddings.embed(artifactContent),
      sourceEntryIds: [entryIds[0]],
    });

    const comind = createComind({ userId: "demo", store, embeddings, llm: new StubLLM(NULL_CRITIC) });
    const { trace } = await comind.runAgent(ctx.id, QUERY);

    console.log("[recall] Part B — recalled artifacts:", trace.recalled.artifacts.map((a) => `[${a.type}] ${a.preview.slice(0, 40)}…`));

    const artifactRecalled = trace.recalled.artifacts.some((a) => a.id === artifact.id);
    const sourceEntryRecalled = trace.recalled.entries.some((e) => e.id === entryIds[0]);
    checkTrue("the derived artifact surfaces in recall", artifactRecalled);
    checkTrue("its source entry is superseded (collapsed under the artifact)", !sourceEntryRecalled);
  }

  // === Part C — relevance floor: memories must be about the message ========
  // Goals/values only REORDER what passes the floor; they can't pull in a
  // memory that isn't about what was said (found in Touchstone 2026-11-14:
  // every memory came up for every message).
  {
    // No words in common with any memory (the stub embedder is bag-of-words, so
    // filler like "the"/"for" counts as overlap — keep the off-topic query clean).
    const OFF_TOPIC = "banana bread recipe";
    const FLOOR = 0.2;

    // No floor (today's default when the provider declares none): an off-topic
    // message still pulls in memories, lifted by the goals and values.
    {
      const store = new InMemoryMemoryStore();
      const embeddings = new StubEmbeddings();
      const { ctx } = await seedWorld(store, embeddings);
      const comind = createComind({ userId: "demo", store, embeddings, llm: new StubLLM(NULL_CRITIC) });
      const r = await comind.recall(ctx.id, OFF_TOPIC);
      checkTrue("without a floor, an off-topic message still recalls memories", r.entries.length > 0, { n: r.entries.length });
    }

    // Floor set by the app: off-topic recalls nothing; on-topic keeps what it's about.
    {
      const store = new InMemoryMemoryStore();
      const embeddings = new StubEmbeddings();
      const { ctx, entryIds } = await seedWorld(store, embeddings);
      const comind = createComind({ userId: "demo", store, embeddings, llm: new StubLLM(NULL_CRITIC), intention: { relevanceFloor: FLOOR } });
      const off = await comind.recall(ctx.id, OFF_TOPIC);
      check("with a floor, an off-topic message recalls nothing", off.entries.length + off.artifacts.length, 0);
      const on = await comind.recall(ctx.id, QUERY, { explain: true });
      console.log("[recall] Part C — on-topic with floor:", on.entries.map((e) => `${e.why!.signals.similarity.value.toFixed(2)} "${e.content.slice(0, 40)}…"`));
      checkTrue("the storage-decision memory still comes up", on.entries.some((e) => e.id === entryIds[0]));
      checkTrue("everything recalled is past the floor", on.entries.every((e) => e.why!.signals.similarity.value >= FLOOR));
    }

    // Floor declared by the embedding provider (it knows its model); the app can turn it off with 0.
    {
      class FlooredEmbeddings extends StubEmbeddings { readonly relevanceFloor = FLOOR; }
      const store = new InMemoryMemoryStore();
      const embeddings = new FlooredEmbeddings();
      const { ctx } = await seedWorld(store, embeddings);
      const declared = createComind({ userId: "demo", store, embeddings, llm: new StubLLM(NULL_CRITIC) });
      check("the provider's declared floor applies", (await declared.recall(ctx.id, OFF_TOPIC)).entries.length, 0);
      const off = createComind({ userId: "demo", store, embeddings, llm: new StubLLM(NULL_CRITIC), intention: { relevanceFloor: 0 } });
      checkTrue("the app can override it (0 = off)", (await off.recall(ctx.id, OFF_TOPIC)).entries.length > 0);
    }
  }

  // === Part D — the goal boost is by meaning, from the strongest single item ==
  // Two goals both close to a memory give it the stronger one's boost, not the
  // sum (loose matches can't add up to a full boost); a memory close to no goal
  // gets none — belonging to the context is its own signal. (Stub embedder:
  // shared words = closeness.)
  {
    const store = new InMemoryMemoryStore();
    const embeddings = new StubEmbeddings();
    const ctx = await store.createContext({ name: "Garden", seedIntent: "" });
    await store.createGoal({ contextId: ctx.id, title: "tomatoes ripening", weight: 1 });
    await store.createGoal({ contextId: ctx.id, title: "tomatoes watering", weight: 1 });
    for (const text of ["tomatoes ripening watering", "quarterly tax forms"]) {
      await store.createMemoryEntry({ contextId: ctx.id, type: "NOTE", content: text, tags: [], embedding: await embeddings.embed(text) });
    }
    const comind = createComind({ userId: "demo", store, embeddings, llm: new StubLLM(NULL_CRITIC), intention: { goalMatch: { from: 0.2, to: 0.6 } } });
    const r = await comind.recall(ctx.id, "tomatoes ripening watering quarterly tax forms", { explain: true });
    const garden = r.entries.find((e) => e.content.startsWith("tomatoes"))?.why;
    const tax = r.entries.find((e) => e.content.startsWith("quarterly"))?.why;
    console.log("[recall] Part D — matched:", garden?.matched.map((m) => [m.source.text, m.similarity.toFixed(2), m.boost.toFixed(2)]));
    check("both goals are close to the garden memory", garden?.matched.map((m) => m.source.text).sort(), ["tomatoes ripening", "tomatoes watering"]);
    const top = 2 * Math.max(DEFAULT_KIND_WEIGHTS.goal * 1.25, DEFAULT_KIND_WEIGHTS.directive, DEFAULT_KIND_WEIGHTS.seedIntent / 2); // heaviest non-outranking item
    check("its boost is the strongest single item's (not the sum)", garden?.signals.intention.value, (2 * DEFAULT_KIND_WEIGHTS.goal) / top);
    check("a memory close to no goal gets no goal boost", [tax?.matched.length, tax?.signals.intention.value], [0, 0]);
    check("belonging to the context is its own signal", [garden?.signals.sameContext.value, tax?.signals.sameContext.value, garden?.signals.sameContext.weight], [1, 1, 0.025]);
    check("too few memories to measure reach: nothing scaled", [garden?.matched[0]?.reach, garden?.matched[0]?.specificity], [null, 1]);
  }

  // === Part E — an item that fits most memories counts for little ===========
  // "today notes" is in nearly every memory (like "I write down what's on my
  // mind" in a journal); "violin practice" is in one. A memory equally close to
  // both gets more from the rare one.
  {
    const store = new InMemoryMemoryStore();
    const embeddings = new StubEmbeddings();
    const ctx = await store.createContext({ name: "Journal", seedIntent: "" });
    await store.createGoal({ contextId: ctx.id, title: "today notes", weight: 1 });
    await store.createGoal({ contextId: ctx.id, title: "violin practice", weight: 1 });
    const texts = [...Array.from({ length: 21 }, (_, i) => `today notes entry${i}`), "violin practice today notes"];
    for (const text of texts) {
      await store.createMemoryEntry({ contextId: ctx.id, type: "NOTE", content: text, tags: [], embedding: await embeddings.embed(text) });
    }
    const opts = { relevanceFloor: 0, goalMatch: { from: 0.2, to: 0.6 } };
    const comind = createComind({ userId: "reach-demo", store, embeddings, llm: new StubLLM(NULL_CRITIC), intention: opts });
    const r = await comind.recall(ctx.id, "violin practice today notes", { explain: true, searchLimit: 30 });
    const both = r.entries.find((e) => e.content.startsWith("violin"))?.why;
    const common = both?.matched.find((m) => m.source.text === "today notes");
    const rare = both?.matched.find((m) => m.source.text === "violin practice");
    console.log("[recall] Part E — reach:", both?.matched.map((m) => [m.source.text, m.reach?.toFixed(2), m.specificity.toFixed(2), m.boost.toFixed(2)]));
    checkTrue("the common item fits most memories", (common?.reach ?? 0) > 0.9);
    checkTrue("the rare one fits few", (rare?.reach ?? 1) < 0.1);
    checkTrue("the common item keeps (1 − reach)² of its boost", Math.abs((common?.specificity ?? 0) - (1 - (common?.reach ?? 0)) ** 2) < 1e-9);
    checkTrue("equally close, the rare item gives the bigger boost", (rare?.boost ?? 0) > (common?.boost ?? 0));
    check("the intention signal is the rare item's boost", both?.signals.intention.value, rare?.boost);

    const off = createComind({ userId: "reach-demo-off", store, embeddings, llm: new StubLLM(NULL_CRITIC), intention: { ...opts, reach: { exponent: 0 } } });
    const o = (await off.recall(ctx.id, "violin practice today notes", { explain: true, searchLimit: 30 })).entries.find((e) => e.content.startsWith("violin"))?.why;
    check("exponent 0 turns it off", o?.matched.map((m) => [m.reach, m.specificity]), [[null, 1], [null, 1]]);
  }

  // === Part F — the root's governing memory can be left out of recall =======
  // An app that hands the root's governing memory to the model on every turn
  // can turn it off for recall (`includeRoot: false`); the context's own goals
  // still boost.
  {
    const store = new InMemoryMemoryStore();
    const embeddings = new StubEmbeddings();
    const root = await store.createContext({ name: "Root", isRoot: true });
    const ctx = await store.createContext({ name: "Garden", seedIntent: "", parentId: root.id });
    await store.createGoal({ contextId: root.id, title: "living my values", weight: 1 });
    await store.createGoal({ contextId: ctx.id, title: "tomatoes ripening", weight: 1 });
    for (const text of ["living my values", "tomatoes ripening"]) {
      await store.createMemoryEntry({ contextId: ctx.id, type: "NOTE", content: text, tags: [], embedding: await embeddings.embed(text) });
    }
    const query = "living my values tomatoes ripening";
    const base = { relevanceFloor: 0, goalMatch: { from: 0.2, to: 0.6 } };
    const why = async (includeRoot?: boolean) => {
      const comind = createComind({ userId: "root-demo", store, embeddings, llm: new StubLLM(NULL_CRITIC), intention: { ...base, includeRoot } });
      const r = await comind.recall(ctx.id, query, { explain: true });
      return {
        values: r.entries.find((e) => e.content.startsWith("living"))?.why,
        garden: r.entries.find((e) => e.content.startsWith("tomatoes"))?.why,
      };
    };
    const on = await why();
    const off = await why(false);
    console.log("[recall] Part F — values memory matched (on/off):", on.values?.matched.map((m) => m.source.text), off.values?.matched.map((m) => m.source.text));
    checkTrue("by default the root's goal boosts", (on.values?.signals.intention.value ?? 0) > 0 && !!on.values?.matched.some((m) => m.source.root));
    check("includeRoot: false leaves the root's goal out", [off.values?.matched.length, off.values?.signals.intention.value], [0, 0]);
    check("the context's own goal still boosts", off.garden?.signals.intention.value, on.garden?.signals.intention.value);
    checkTrue("…and is above zero", (off.garden?.signals.intention.value ?? 0) > 0);
  }

  report();
}

main().catch((e) => {
  console.error("[recall] error:", e);
  process.exitCode = 1;
});
