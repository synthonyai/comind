/**
 * Coherence oracle — pins the coherence check's contract (the model is scripted):
 *
 *   1. The prompt carries the root's goals and the given contexts' goals, with
 *      their drifting and living signs, the parts, and watch words as hints only.
 *   2. The model's numbers map back: goal → id/title/context, sign → its words,
 *      part → the caller's part id. Numbers that don't exist are dropped; a living
 *      finding needs a sign.
 *   3. A drift on a goal that outranks (the root's) is never weaker than medium.
 *   4. At most MAX_LIVING living findings, the clearest kept.
 *   5. Nothing to check → no model call.
 *
 * Usage: npm run characterize:coherence
 */

import { createComind, MAX_LIVING, type LLMProvider, type LLMJob } from "@/lib/comind";
import { InMemoryMemoryStore } from "@/demo/inMemoryStore";
import { StubEmbeddings, makeChecker } from "@/characterization/stubs";

class ScriptedLLM implements LLMProvider {
  readonly prompts: string[] = [];
  constructor(private readonly reply: unknown) {}
  async generateStructured<T>(params: { job: LLMJob; prompt: string }): Promise<T> {
    if (params.job !== "coherence") throw new Error(`unexpected job ${params.job}`);
    this.prompts.push(params.prompt);
    return this.reply as T;
  }
  async *streamText(): AsyncIterable<string> {
    yield "";
  }
}

async function main() {
  const { check, checkTrue, report } = makeChecker("coherence");
  const store = new InMemoryMemoryStore();
  const root = await store.createContext({ name: "Life", isRoot: true });
  const health = await store.createContext({ name: "Health", parentId: root.id, watchWords: [{ text: "skipped" }] });
  const other = await store.createContext({ name: "Work", parentId: root.id });
  const present = await store.createGoal({ contextId: root.id, title: "Be present", standing: true, signs: { negative: ["Planning the next thing mid-task"], positive: ["I gave one thing my full attention"] } });
  const gym = await store.createGoal({ contextId: health.id, title: "Work out every morning", standing: true });
  await store.createGoal({ contextId: other.id, title: "Ship the report" });

  const parts = [
    { id: "plan", text: "Plan: gym at 9." },
    { id: "day", text: "Skipped the gym. Was planning tomorrow while cooking. Enjoyed a slow lunch, fully there." },
  ];
  const llm = new ScriptedLLM({
    findings: [
      { kind: "drift", part: 1, goal: 0, sign: 0, evidence: "planning tomorrow while cooking", why: "Planning mid-task.", strength: "low" },
      { kind: "drift", part: 1, goal: 1, sign: null, evidence: "Skipped the gym", why: "Clear conflict.", strength: "medium" },
      { kind: "living", part: 1, goal: 0, sign: 0, evidence: "fully there", why: "Present.", strength: "medium" },
      { kind: "living", part: 1, goal: 1, sign: null, evidence: "x", why: "no sign", strength: "low" },
      { kind: "drift", part: 9, goal: 7, sign: 0, evidence: "x", why: "no such goal", strength: "high" },
    ],
  });
  const comind = createComind({ userId: "demo", store, embeddings: new StubEmbeddings(), llm });
  const r = await comind.checkCoherence({ parts, contextIds: [health.id], when: "2026-11-30" });

  const p = llm.prompts[0] ?? "";
  checkTrue("the prompt has the root's goal (outranks) and the context's goal", p.includes("[Life, outranks] Be present") && p.includes("[Health] Work out every morning"));
  checkTrue("…not goals from contexts it wasn't given", !p.includes("Ship the report"));
  checkTrue("…drifting and living signs, word for word", p.includes("drifting sign 0: Planning the next thing mid-task") && p.includes("living sign 0: I gave one thing my full attention"));
  checkTrue("…a goal without drifting signs says only a clear conflict counts", p.includes("only a clear, direct conflict"));
  checkTrue("…watch words as hints, and the parts", p.includes("Watch words (hints only") && p.includes("skipped") && p.includes("P1:\nSkipped the gym"));

  check("three findings survive (a living one without a sign and an unknown goal are dropped)", r.findings.length, 3);
  const [drift, conflict, living] = r.findings;
  check("drift maps to the goal, the sign's words and the part id",
    [drift.goalId, drift.sign, drift.partId, drift.kind], [present.id, "Planning the next thing mid-task", "day", "drift"]);
  check("a drift on a goal that outranks is never weaker than medium", drift.strength, "medium");
  check("a clear conflict with a sign-less goal has no sign", [conflict.goalId, conflict.sign, conflict.outranks], [gym.id, null, false]);
  check("a living sign is noted too", [living.kind, living.sign], ["living", "I gave one thing my full attention"]);
  check("it reports how many goals it checked", r.goalsChecked, 2);

  // Too many living findings → only the clearest MAX_LIVING survive (drifts all stay).
  const lively = new ScriptedLLM({
    findings: [
      { kind: "living", part: 1, goal: 0, sign: 0, evidence: "a", why: ".", strength: "low" },
      { kind: "living", part: 0, goal: 0, sign: 0, evidence: "b", why: ".", strength: "high" },
      { kind: "living", part: 1, goal: 0, sign: 0, evidence: "c", why: ".", strength: "medium" },
      { kind: "drift", part: 1, goal: 1, sign: null, evidence: "d", why: ".", strength: "low" },
    ],
  });
  const r3 = await createComind({ userId: "demo", store, embeddings: new StubEmbeddings(), llm: lively }).checkCoherence({ parts, contextIds: [health.id] });
  check(`at most ${MAX_LIVING} living findings, the clearest; drifts all stay`, r3.findings.map((f) => f.evidence), ["b", "c", "d"]);
  checkTrue("the prompt asks for plain matches only", (lively.prompts[0] ?? "").includes("not something loosely related"));

  const quiet = new ScriptedLLM({ findings: [] });
  const r2 = await createComind({ userId: "demo", store, embeddings: new StubEmbeddings(), llm: quiet }).checkCoherence({ parts: [{ id: "a", text: "  " }], contextIds: [health.id] });
  check("nothing to check → no model call", [r2.findings.length, quiet.prompts.length], [0, 0]);

  report();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
