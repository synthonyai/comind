/**
 * Routines oracle — pins step-by-step ways of working (the model is scripted):
 *
 *   1. A routine is stored with its steps in order; steps can be added, edited,
 *      reordered and removed one at a time.
 *   2. Routines apply in their context and every context under it (the root's
 *      everywhere); the context's own come first.
 *   3. Triggers: `firstToday` can start only while no routine has run here today;
 *      `laterToday` only after one has; `onRequest` / `anyTime` always. "Today"
 *      is the host's day (time zone).
 *   4. The prompt lists what can start now (with its steps and phrases) and
 *      what can't (with why); with a tool-using provider it offers
 *      start_routine and routine_step.
 *   5. start_routine records a run; a "not now" routine needs force; routine_step
 *      checks steps off (done or skipped) and says what's left; the turn reports
 *      the progress and that it changed.
 *   6. The next turn picks the unfinished run up ("In progress"), and once a
 *      routine has run, `firstToday` ones are "not now" and `laterToday` ones open.
 *   7. An area's outranking directives reach the contexts inside it; its others don't.
 *
 * Usage: npm run characterize:routines
 */

import { createComind, type LLMProvider, type LLMJob, type LLMTool } from "@/lib/comind";
import { InMemoryMemoryStore } from "@/demo/inMemoryStore";
import { StubEmbeddings, makeChecker } from "@/characterization/stubs";

type Call = { name: string; input: unknown };

class ToolLLM implements LLMProvider {
  results: string[] = [];
  system = "";
  tools: LLMTool[] = [];
  constructor(private readonly calls: Call[]) {}
  async generateStructured<T>(): Promise<T> {
    throw new Error("not used");
  }
  async *streamText(params: { system: string }): AsyncIterable<string> {
    this.system = params.system;
    yield "plain reply";
  }
  async *streamWithTools(params: { job: LLMJob; system: string; tools: LLMTool[]; runTool: (c: Call) => Promise<string> }): AsyncIterable<string> {
    this.system = params.system;
    this.tools = params.tools;
    for (const c of this.calls) this.results.push(await params.runTool(c));
    yield "ok";
  }
}

async function main() {
  const { check, checkTrue, report } = makeChecker("routines");
  const store = new InMemoryMemoryStore();
  const embeddings = new StubEmbeddings();
  const root = await store.createContext({ name: "Life", isRoot: true });
  const area = await store.createContext({ name: "Work", parentId: root.id });
  const days = await store.createContext({ name: "Days", parentId: area.id });
  await store.createAgentProfile({ name: "Work guide", homeContextId: area.id });
  await store.createGoverningItem({ contextId: area.id, kind: "directive", text: "Never book meetings before 10", outranks: true });
  await store.createGoverningItem({ contextId: area.id, kind: "directive", text: "Prefer short answers" });
  await store.createAgentProfile({ name: "Days guide", homeContextId: days.id });

  const base = createComind({ userId: "demo", store, embeddings, llm: new ToolLLM([]) });

  // 1. Steps.
  const morning = await base.routines.add({
    contextId: days.id, name: "Morning review", trigger: "firstToday", phrases: ["check-in"], when: "my first check-in of the day",
    steps: [{ title: "Look back", text: "Ask how yesterday went." }, { title: "Plan", text: "Make a small plan.", required: false }],
  });
  const extra = await base.routines.addStep({ routineId: morning.id, title: "Write it down", text: "Put the plan in the note." });
  await base.routines.updateStep(extra.id, { text: "Put the plan in today's note." });
  let listed = (await base.routines.list(days.id))[0];
  check("steps in order", listed.steps.map((s) => s.title), ["Look back", "Plan", "Write it down"]);
  check("required by default; optional kept", listed.steps.map((s) => s.required), [true, false, true]);
  const temp = await base.routines.addStep({ routineId: morning.id, title: "Temp", text: "x", order: -1 });
  check("a step can go first", (await base.routines.list(days.id))[0].steps[0].title, "Temp");
  await base.routines.removeStep(temp.id);
  listed = (await base.routines.list(days.id))[0];
  check("a step can be removed", listed.steps.length, 3);

  await base.routines.add({ contextId: days.id, name: "Progress", trigger: "laterToday", phrases: ["check-in"], steps: [{ title: "Update", text: "What changed?" }] });
  await base.routines.add({ contextId: area.id, name: "Wrap up", trigger: "onRequest", phrases: ["wrapping up"], steps: [{ title: "Close", text: "Note what's open." }] });
  await base.routines.add({ contextId: root.id, name: "Breathe", trigger: "anyTime", steps: [{ title: "Pause", text: "Suggest a breath." }] });

  // 2–3. What applies, and when.
  const now = new Date("2026-12-05T09:00:00Z");
  let state = await base.routines.state(days.id, { now, timeZone: "UTC" });
  check("own, then the area's, then the root's", state.routines.map((a) => [a.routine.name, a.from]), [
    ["Morning review", "own"], ["Progress", "own"], ["Wrap up", "inherited"], ["Breathe", "root"],
  ]);
  check("before any run: first-today open, later-today not", state.routines.map((a) => a.available), [true, false, true, true]);
  check("nothing has run", [state.today.length, state.active], [0, null]);

  // 4–5. A turn: the prompt, the tools, starting and checking off.
  const llm = new ToolLLM([
    { name: "start_routine", input: { name: "Progress" } },
    { name: "start_routine", input: { name: "Morning review" } },
    { name: "routine_step", input: { step: 1 } },
    { name: "routine_step", input: { step: 2, skipped: true } },
    { name: "routine_step", input: { step: 9 } },
  ]);
  const comind = createComind({ userId: "demo", store, embeddings, llm });
  const t1 = await comind.reply(days.id, "check-in", { now, timeZone: "UTC" });
  for await (const _ of t1.stream) { /* drain */ }
  checkTrue("the prompt lists the routines", llm.system.includes("# Routines") && llm.system.includes("## Morning review — can start now"));
  checkTrue("steps carry must / optional", llm.system.includes("1. Look back (must not skip): Ask how yesterday went.") && llm.system.includes("2. Plan (optional)"));
  checkTrue("phrases are named", llm.system.includes('"check-in"'));
  checkTrue("a not-now routine says why", llm.system.includes("## Progress — not now: it is only for after another routine has run here today"));
  checkTrue("an inherited routine says where from", llm.system.includes("## Wrap up (from Work) — can start now"));
  check("the routine tools are offered", llm.tools.map((t) => t.name).filter((n) => n.includes("routine")), ["start_routine", "routine_step"]);
  checkTrue("not now without force", llm.results[0].startsWith("Progress isn't for now"));
  checkTrue("started", llm.results[1].startsWith("Started Morning review"));
  check("step results", [llm.results[2], llm.results[3]], [
    "1. Look back: done. Still open: 2. Plan; 3. Write it down (must not skip).",
    "2. Plan: skipped. Still open: 3. Write it down (must not skip).",
  ]);
  checkTrue("an unknown step is refused", llm.results[4].includes("has no step 9"));
  const r1 = t1.routine();
  check("the turn reports progress", [r1.changed, r1.progress?.routine.name, r1.progress?.steps.map((s) => s.status), r1.progress?.finished], [
    true, "Morning review", ["done", "skipped", "open"], false,
  ]);

  // 6. The next turn picks it up; triggers move on.
  const llm2 = new ToolLLM([{ name: "routine_step", input: { step: 3 } }]);
  const later = new Date("2026-12-05T15:00:00Z");
  const t2 = await createComind({ userId: "demo", store, embeddings, llm: llm2 }).reply(days.id, "hi again", { now: later, timeZone: "UTC" });
  for await (const _ of t2.stream) { /* drain */ }
  checkTrue("in progress, from the first open step", llm2.system.includes("## In progress: Morning review") && llm2.system.includes("Still open: 3. Write it down (must not skip)."));
  check("finishing it", [llm2.results[0], t2.routine().progress?.finished], ["3. Write it down: done. Morning review is finished.", true]);
  state = await base.routines.state(days.id, { now: later, timeZone: "UTC" });
  check("after a run: first-today closed, later-today open", state.routines.map((a) => a.available), [false, true, true, true]);
  check("today's runs", state.today.map((p) => [p.routine.name, p.finished]), [["Morning review", true]]);
  check("nothing in progress", state.active, null);
  const nextDay = await base.routines.state(days.id, { now: new Date("2026-12-06T08:00:00Z"), timeZone: "UTC" });
  check("a new day starts fresh", nextDay.routines.map((a) => a.available), [true, false, true, true]);
  // The host's day: 23:30 UTC on Dec 5 is already Dec 6 in Istanbul.
  const tz = await base.routines.state(days.id, { now: new Date("2026-12-05T23:30:00Z"), timeZone: "Europe/Istanbul" });
  check("today is the host's day", tz.today.length, 0);

  // 7. Inherited directives that come first.
  checkTrue("an area's comes-first directive applies inside it", llm2.system.includes("## Instructions that come first here too\n- Never book meetings before 10 (comes first)"));
  checkTrue("its other directives don't", !llm2.system.includes("Prefer short answers"));

  // Without a tool-using provider: the routines are still told, no tools.
  const plain: LLMProvider = { generateStructured: llm.generateStructured, streamText: (p) => llm.streamText(p) };
  const t3 = await createComind({ userId: "demo", store, embeddings, llm: plain }).reply(days.id, "?", { now: later, timeZone: "UTC" });
  for await (const _ of t3.stream) { /* drain */ }
  checkTrue("no tools: routines told, tool wording left out", llm.system.includes("# Routines") && !llm.system.includes("start_routine"));

  // A context without routines (anywhere above it either) gets no section.
  const lone = await createComind({ userId: "demo", store: new InMemoryMemoryStore(), embeddings, llm: new ToolLLM([]) });
  checkTrue("no routines, no section", (await lone.routines.state("nowhere")).routines.length === 0);

  report();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
