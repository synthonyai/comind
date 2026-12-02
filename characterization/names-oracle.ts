/**
 * Names oracle — pins how names (people, places, named things) work in recall:
 *
 *   1. Names are spotted in text without a model: known names and aliases, plus
 *      words capitalised mid-sentence (not at a sentence start, not "I", months,
 *      weekdays, nor a word also written in lowercase there).
 *   2. A rare shared name counts more than a common one (`nameRarity`).
 *   3. `nameMemories` (the `names` job) saves each memory's names in their main
 *      spelling and grows the known-names list; a known alias maps to its name.
 *   4. Recall: a memory that names someone in the message joins the pool even
 *      when the meaning search didn't fetch it — by its names list (alias in the
 *      message) or by the name in its text (not named yet); a shared name passes
 *      the relevance floor; a name every memory mentions adds nothing.
 *
 * Usage: npm run characterize:names
 */

import { createComind, findNamesInText, nameRarity, type LLMProvider, type LLMJob } from "@/lib/comind";
import { InMemoryMemoryStore } from "@/demo/inMemoryStore";
import { StubEmbeddings, makeChecker } from "@/characterization/stubs";

/** Answers the `names` job from a script (one reply per call); records each prompt. */
class NamesLLM implements LLMProvider {
  readonly prompts: string[] = [];
  constructor(private readonly replies: unknown[]) {}
  async generateStructured<T>(params: { job: LLMJob; prompt: string }): Promise<T> {
    if (params.job !== "names") throw new Error(`unexpected job ${params.job}`);
    this.prompts.push(params.prompt);
    return this.replies.shift() as T;
  }
  async *streamText(): AsyncIterable<string> {
    yield "";
  }
}

const names = (text: string, known = [] as { name: string; aliases: string[] }[]) =>
  findNamesInText(text, known).map((n) => n.name).sort();

async function main() {
  const { check, checkTrue, report } = makeChecker("names");

  // === 1: spotting names in text ===========================================
  console.log("[names] spotting names in text…");
  check("a mid-sentence capitalised word is a name; sentence starts, 'I' and months aren't",
    names("Yesterday I told Jennifer where I stand. In November we met in Tbilisi."), ["Jennifer", "Tbilisi"]);
  check("possessive → the name", names("I read Jennifer's reply twice."), ["Jennifer"]);
  check("a word also written in lowercase is an ordinary word", names("It felt Calm, then calm again."), []);
  check("list items and headings start a line", names("### Plans\n- Write to Mara\n- Call home"), ["Mara"]);
  check("title-case words in a heading aren't names", names("### November 26 — Reflections on Jennifer\nI wrote to Jennifer."), ["Jennifer"]);
  check("a known alias finds its name, even at a sentence start",
    findNamesInText("Jen called back.", [{ name: "Jennifer", aliases: ["Jen"] }]),
    [{ name: "Jennifer", spellings: ["Jennifer", "Jen"] }]);

  // === 2: rarity ============================================================
  check("a name in one memory counts fully", nameRarity(1, 100), 1);
  check("a name in every memory counts nothing", nameRarity(100, 100), 0);
  checkTrue("rarer counts more", nameRarity(5, 100) > nameRarity(40, 100));

  // === 3: nameMemories ======================================================
  {
    console.log("[names] the names job…");
    const store = new InMemoryMemoryStore();
    const embeddings = new StubEmbeddings();
    const ctx = await store.createContext({ name: "Life" });
    const llm = new NamesLLM([
      { memories: [{ index: 1, names: [{ name: "Jennifer", aliases: ["Jen"] }] }, { index: 2, names: [] }] },
      { memories: [{ index: 1, names: [{ name: "Jen", aliases: [] }, { name: "Tbilisi", aliases: [] }] }] },
    ]);
    const comind = createComind({ userId: "demo", store, embeddings, llm });
    const a = await comind.storeMemory({ contextId: ctx.id, content: "Jen and I walked by the river." });
    const b = await comind.storeMemory({ contextId: ctx.id, content: "Slept badly, too much coffee." });
    const r1 = await comind.nameMemories({ entryIds: [a.id, b.id] });
    check("both memories named", r1.named, 2);
    check("names saved in their main spelling", (await store.getMemoryEntry(a.id))?.names, ["Jennifer"]);
    check("a memory with no names gets none", (await store.getMemoryEntry(b.id))?.names, []);
    check("the known-names list learns the name and alias", await comind.listKnownNames(), [{ name: "Jennifer", aliases: ["Jen"] }]);

    const c = await comind.storeMemory({ contextId: ctx.id, content: "Jen flies to Tbilisi soon." });
    await comind.nameMemories({ entryIds: [c.id] });
    checkTrue("the prompt shows known names with their aliases", llm.prompts[1].includes("- Jennifer (also written: Jen)"));
    check("a known alias from the model maps to the main name", (await store.getMemoryEntry(c.id))?.names, ["Jennifer", "Tbilisi"]);
    check("a new name joins the list", (await comind.listKnownNames()).map((k) => k.name), ["Jennifer", "Tbilisi"]);
  }

  // === 4: names in recall ===================================================
  {
    console.log("[names] names in recall…");
    const store = new InMemoryMemoryStore();
    const embeddings = new StubEmbeddings();
    const ctx = await store.createContext({ name: "Life" });
    const add = async (content: string, entryNames: string[] = []) =>
      store.createMemoryEntry({ contextId: ctx.id, type: "NOTE", content, tags: [], names: entryNames, embedding: await embeddings.embed(content) });
    for (let i = 0; i < 4; i++) await add(`staying for three weeks arrives tomorrow plan ${i}`);
    const named = await add("Dinner with Jen was lovely.", ["Jennifer"]); // named, alias in its text
    const unnamed = await add("A long talk with Jennifer about the visit."); // not named yet
    await store.saveKnownNames([{ name: "Jennifer", aliases: ["Jen"] }]);

    const comind = createComind({ userId: "demo", store, embeddings, llm: new NamesLLM([]) });
    const query = "She arrives tomorrow and is staying for three weeks — Jennifer, I mean.";
    const r = await comind.recall(ctx.id, query, { explain: true, searchLimit: 2 });
    const ids = r.entries.map((e) => e.id);
    checkTrue("a named memory the meaning search missed joins the pool", ids.includes(named.id), ids);
    checkTrue("…and one not named yet, by the name in its text", ids.includes(unnamed.id));
    check("why says which name it shares", r.entries.find((e) => e.id === named.id)?.why?.sharedNames, ["Jennifer"]);
    const sig = r.entries.find((e) => e.id === named.id)?.why?.signals.names;
    checkTrue("the names signal counts it", (sig?.contribution ?? 0) > 0, sig);
    check("a memory sharing no name gets nothing from names",
      r.entries.filter((e) => e.why?.sharedNames.length === 0).every((e) => e.why?.signals.names.value === 0), true);

    const byAlias = await comind.recall(ctx.id, "Jen texted me.", { explain: true, searchLimit: 2 });
    checkTrue("an alias in the message finds memories naming the person (by list or text)", [named.id, unnamed.id].every((id) => byAlias.entries.some((e) => e.id === id)));

    class Floored extends StubEmbeddings { readonly relevanceFloor = 0.9; }
    const floored = createComind({ userId: "demo", store, embeddings: new Floored(), llm: new NamesLLM([]) });
    const f = await floored.recall(ctx.id, query, { explain: true });
    checkTrue("a shared name passes the relevance floor (nothing else does here)",
      f.entries.length > 0 && f.entries.every((e) => (e.why?.sharedNames.length ?? 0) > 0), f.entries.map((e) => e.content));
  }
  {
    const store = new InMemoryMemoryStore();
    const embeddings = new StubEmbeddings();
    const ctx = await store.createContext({ name: "Work" });
    for (const t of ["Fixed a bug in Touchstone.", "Touchstone import works.", "Touchstone UI tweaks."]) {
      await store.createMemoryEntry({ contextId: ctx.id, type: "NOTE", content: t, tags: [], embedding: await embeddings.embed(t) });
    }
    const comind = createComind({ userId: "demo", store, embeddings, llm: new NamesLLM([]) });
    const r = await comind.recall(ctx.id, "More work on Touchstone today.", { explain: true });
    checkTrue("a name every memory mentions adds nothing", r.entries.every((e) => e.why?.signals.names.value === 0));
  }

  // === 5: home-only memories ==============================================
  {
    console.log("[names] home-only memories…");
    const store = new InMemoryMemoryStore();
    const embeddings = new StubEmbeddings();
    const home = await store.createContext({ name: "Days" });
    const away = await store.createContext({ name: "Health" });
    const comind = createComind({ userId: "demo", store, embeddings, llm: new NamesLLM([]) });
    const full = await comind.storeMemory({ contextId: home.id, content: "Went to the gym with Mara, then planned the week.", homeOnly: true });
    const part = await comind.storeMemory({ contextId: away.id, content: "Went to the gym with Mara." });
    const fromHome = (await comind.recall(home.id, "the gym with Mara")).entries.map((e) => e.id);
    const fromAway = (await comind.recall(away.id, "the gym with Mara")).entries.map((e) => e.id);
    checkTrue("a home-only memory is found from its own context", fromHome.includes(full.id), fromHome);
    checkTrue("…but not from another (by meaning or by name)", !fromAway.includes(full.id) && fromAway.includes(part.id), fromAway);
  }

  report();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
