// lib/comind/routines.ts
//
// Routines: step-by-step ways of working that the agent follows when their
// moment comes (see `Routine`). This file holds what a turn needs:
//
//   - `loadRoutineState` — which routines apply here (this context's, the
//     contexts it sits in, the root's), which can start NOW (their trigger,
//     against what has already run today), and the run in progress, if any.
//   - `routinesBlock`    — that state as a prompt section.
//   - `routineTools`     — two tools the agent uses to start a routine and check
//     off its steps, so progress is kept by code, not left to the model's memory.
//
// Pure apart from the injected store; the day boundary is the host's time zone.

import { dayOf } from '@/lib/comind/agentRuntime/promptAssembler';
import { loadAncestorIds } from '@/lib/comind/continuity';
import type { LLMTool, MemoryStore } from '@/lib/comind/providers';
import type { Routine, RoutineRun, RoutineStep } from '@/lib/comind/types';

/** Where a routine comes from, relative to the turn's context. */
export type RoutineSource = 'own' | 'inherited' | 'root';

export interface ApplicableRoutine {
  routine: Routine;
  from: RoutineSource;
  /** The owning context's name, for routines from elsewhere. */
  contextName?: string | null;
  /** Whether its trigger allows starting it now. */
  available: boolean;
  /** Why not, when it isn't. */
  reason?: string;
}

export type StepStatus = 'done' | 'skipped' | 'open';

/** A run with each of its routine's steps marked. */
export interface RoutineProgress {
  runId: string;
  routine: { id: string; name: string };
  startedAt: Date;
  steps: { id: string; title: string; required: boolean; status: StepStatus }[];
  finished: boolean;
}

export interface RoutineState {
  routines: ApplicableRoutine[];
  /** Runs in this context today (oldest first), with progress. */
  today: RoutineProgress[];
  /** The latest unfinished run today, picked up where it stopped. */
  active: RoutineProgress | null;
}

/** How far back to read runs before filtering to the host's "today" (covers any time zone). */
const LOOKBACK_MS = 36 * 60 * 60 * 1000;

export function progressOf(run: RoutineRun, routine: Routine): RoutineProgress {
  const done = new Set(run.doneStepIds);
  const skipped = new Set(run.skippedStepIds);
  const steps = routine.steps.map(s => ({
    id: s.id, title: s.title, required: s.required,
    status: (done.has(s.id) ? 'done' : skipped.has(s.id) ? 'skipped' : 'open') as StepStatus,
  }));
  return {
    runId: run.id,
    routine: { id: routine.id, name: routine.name },
    startedAt: run.startedAt,
    steps,
    finished: steps.every(s => s.status !== 'open'),
  };
}

function availability(r: Routine, ranToday: boolean): { available: boolean; reason?: string } {
  if (r.trigger === 'firstToday' && ranToday)
    return { available: false, reason: 'it is only for the first routine of the day here, and one has already run today' };
  if (r.trigger === 'laterToday' && !ranToday)
    return { available: false, reason: 'it is only for after another routine has run here today, and none has yet' };
  return { available: true };
}

/**
 * The routines that apply in `contextId` and where each stands now. `frames`
 * are the contexts whose routines apply — the context itself, the contexts it
 * sits in, and the root — each tagged with where it comes from.
 */
export async function loadRoutineState(
  store: MemoryStore,
  contextId: string,
  frames: { contextId: string; from: RoutineSource; name?: string | null }[],
  when: { now?: Date; timeZone?: string } = {},
): Promise<RoutineState> {
  const now = when.now ?? new Date();
  const [lists, runs] = await Promise.all([
    Promise.all(frames.map(f => store.listRoutines(f.contextId))),
    store.listRoutineRuns({ contextId, since: new Date(now.getTime() - LOOKBACK_MS) }),
  ]);
  const today = dayOf(now, when.timeZone);
  const runsToday = runs.filter(r => dayOf(r.startedAt, when.timeZone) === today);
  const byId = new Map(lists.flat().map(r => [r.id, r]));
  const progress = runsToday.flatMap(run => {
    const routine = byId.get(run.routineId);
    return routine ? [progressOf(run, routine)] : [];
  });
  const ranToday = progress.length > 0;
  // This context's own first, then the contexts it sits in (nearest first), then the root.
  const order: RoutineSource[] = ['own', 'inherited', 'root'];
  const routines = frames
    .map((f, i) => ({ f, list: lists[i] }))
    .sort((a, b) => order.indexOf(a.f.from) - order.indexOf(b.f.from))
    .flatMap(({ f, list }) => list.map(routine => ({
      routine, from: f.from,
      ...(f.from === 'own' ? {} : { contextName: f.name ?? null }),
      ...availability(routine, ranToday),
    })));
  const active = [...progress].reverse().find(p => !p.finished) ?? null;
  return { routines, today: progress, active };
}

// --- The prompt section -----------------------------------------------------

const time = (d: Date, timeZone?: string) =>
  d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone });

const stepLine = (s: RoutineStep, i: number) =>
  `${i + 1}. ${s.title}${s.required ? ' (must not skip)' : ' (optional)'}: ${s.text}`;

function startsWhen(r: Routine): string {
  const asked = r.phrases.length ? `when the person asks for it (for example: ${r.phrases.map(p => `"${p}"`).join(', ')})` : '';
  switch (r.trigger) {
    case 'firstToday': return `The first routine of the day here, ${asked || 'at the start of the first conversation today'}.`;
    case 'laterToday': return `After another routine has run here today, ${asked || 'at the start of a later conversation today'}.`;
    case 'onRequest': return asked ? `Starts ${asked}.` : 'Starts when the person asks for it.';
    case 'anyTime': return asked ? `Any time it fits, or ${asked}.` : 'Any time it fits.';
  }
}

function progressLine(p: RoutineProgress, timeZone?: string): string {
  const mark = (s: RoutineProgress['steps'][number], i: number) =>
    `${i + 1}. ${s.title}${s.status === 'open' ? (s.required ? ' (must not skip)' : ' (optional)') : ''}`;
  const by = (st: StepStatus) => p.steps.map((s, i) => [s, i] as const).filter(([s]) => s.status === st).map(([s, i]) => mark(s, i));
  const done = by('done'), skipped = by('skipped'), open = by('open');
  return [
    `Started ${time(p.startedAt, timeZone)}.`,
    `Done: ${done.length ? done.join('; ') : 'nothing yet'}.`,
    ...(skipped.length ? [`Skipped (the person chose to): ${skipped.join('; ')}.`] : []),
    `Still open: ${open.length ? open.join('; ') : 'nothing — it is finished'}.`,
  ].join('\n');
}

/**
 * The routines as a prompt section. `withTools`: the agent can call the
 * routine tools (otherwise it is only told the routines and their state).
 */
export function routinesBlock(state: RoutineState, opts: { withTools: boolean; timeZone?: string }): string {
  if (!state.routines.length) return '';
  const tz = opts.timeZone;
  const lines: string[] = [
    '# Routines — step-by-step ways of working here',
    "A routine is followed when its moment comes. Go through its steps in order; ask what the current step needs (short steps can share a reply). A step marked \"must not skip\" is never dropped quietly: it is done only when it's covered or the person explicitly says to skip it. An optional step can be left out when it doesn't fit.",
  ];
  if (opts.withTools) lines.push(
    'Use the tools: start_routine when one begins (before your reply), and routine_step the moment a step is covered — you did what it says (e.g. with another tool) or the person answered what it asks — or the person skips it. Check off in the same reply, before you answer; a step only asked about is still open. What is done is kept from these calls, not from memory.',
  );
  if (state.active) {
    const r = state.routines.find(x => x.routine.id === state.active!.routine.id)?.routine;
    lines.push('', `## In progress: ${state.active.routine.name}`, progressLine(state.active, tz),
      'Carry on from the first open step; don\'t start it over.');
    if (r) lines.push('Its steps:', ...r.steps.map(stepLine));
  }
  const finished = state.today.filter(p => p.finished);
  if (finished.length) lines.push('', `Already run here today: ${finished.map(p => `${p.routine.name} (${time(p.startedAt, tz)}, finished)`).join('; ')}.`);
  for (const a of state.routines) {
    if (state.active?.routine.id === a.routine.id) continue;
    const r = a.routine;
    const from = a.from === 'own' ? '' : ` (from ${a.contextName ?? (a.from === 'root' ? 'the root context' : 'a wider context')})`;
    if (!a.available) {
      lines.push('', `## ${r.name}${from} — not now: ${a.reason}.`, ...(r.when ? [`When: ${r.when}`] : []));
      continue;
    }
    lines.push('', `## ${r.name}${from} — can start now`);
    if (r.when) lines.push(`When: ${r.when}`);
    lines.push(startsWhen(r), 'Steps:', ...r.steps.map(stepLine));
  }
  return lines.join('\n');
}

// --- The tools --------------------------------------------------------------

export const ROUTINE_TOOL_NAMES = ['start_routine', 'routine_step'] as const;

export function routineToolSpecs(state: RoutineState): LLMTool[] {
  const names = state.routines.map(a => a.routine.name);
  return [
    {
      name: 'start_routine',
      description: 'Start one of the routines (see "Routines"), when its moment has come. Call it before replying with its first step. A routine marked "not now" can only be started with force: true, and only when the person explicitly asks for that one.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', enum: names, description: 'The routine to start.' },
          force: { type: 'boolean', description: 'Start it although it is "not now" (only when the person explicitly asked for it).' },
        },
        required: ['name'],
      },
    },
    {
      name: 'routine_step',
      description: 'Check off a step of the routine in progress: once it is covered, or (skipped: true) when the person says to skip it. Call it once per step; several calls may go together.',
      inputSchema: {
        type: 'object',
        properties: {
          step: { type: 'integer', minimum: 1, description: "The step's number in the routine." },
          skipped: { type: 'boolean', description: 'The person chose to skip it.' },
        },
        required: ['step'],
      },
    },
  ];
}

/**
 * Runs the routine tools for one reply. Keeps the run in progress as the agent
 * starts a routine and checks off steps; `progress()` is where it stands now.
 */
export function routineToolRunner(store: MemoryStore, contextId: string, state: RoutineState, when: { now?: Date; timeZone?: string } = {}) {
  let active = state.active;
  let touched = false;
  const routineOf = (id: string) => state.routines.find(a => a.routine.id === id)?.routine;
  const left = (p: RoutineProgress) => {
    const open = p.steps.map((s, i) => [s, i] as const).filter(([s]) => s.status === 'open');
    return open.length
      ? `Still open: ${open.map(([s, i]) => `${i + 1}. ${s.title}${s.required ? ' (must not skip)' : ''}`).join('; ')}.`
      : `${p.routine.name} is finished.`;
  };

  async function run(call: { name: string; input: unknown }): Promise<string> {
    const input = (call.input ?? {}) as { name?: string; force?: boolean; step?: number; skipped?: boolean };
    if (call.name === 'start_routine') {
      const a = state.routines.find(x => x.routine.name.toLowerCase() === String(input.name ?? '').trim().toLowerCase());
      if (!a) return `No routine called "${input.name}". Routines here: ${state.routines.map(x => x.routine.name).join(', ')}.`;
      if (!a.available && !input.force) return `${a.routine.name} isn't for now: ${a.reason}. Only if the person explicitly asked for it, call again with force: true.`;
      if (active?.routine.id === a.routine.id) return `${a.routine.name} is already in progress. ${left(active)}`;
      const created = await store.createRoutineRun({ routineId: a.routine.id, contextId, startedAt: when.now });
      active = progressOf(created, a.routine);
      touched = true;
      return `Started ${a.routine.name}. Steps:\n${a.routine.steps.map(stepLine).join('\n')}\nCheck each one off with routine_step as soon as it's covered, in this reply too.`;
    }
    if (call.name === 'routine_step') {
      if (!active) return 'No routine is in progress. Start one with start_routine first.';
      const routine = routineOf(active.routine.id);
      const n = Number(input.step);
      const step = routine?.steps[n - 1];
      if (!routine || !step) return `${active.routine.name} has no step ${input.step}. It has ${routine?.steps.length ?? 0}.`;
      const prev = active.steps;
      const done = prev.filter(s => s.status === 'done' && s.id !== step.id).map(s => s.id);
      const skipped = prev.filter(s => s.status === 'skipped' && s.id !== step.id).map(s => s.id);
      (input.skipped ? skipped : done).push(step.id);
      const updated = await store.updateRoutineRun(active.runId, { doneStepIds: done, skippedStepIds: skipped });
      active = progressOf(updated, routine);
      touched = true;
      return `${n}. ${step.title}: ${input.skipped ? 'skipped' : 'done'}. ${left(active)}`;
    }
    return `No tool named ${call.name}.`;
  }

  return {
    run,
    /** The run in progress (or just finished in this reply), and whether this reply changed it. */
    progress: () => ({ progress: active, changed: touched }),
  };
}

/**
 * The contexts whose routines apply in `contextId`: itself, the contexts it
 * sits in (nearest first), and the root — for `loadRoutineState` outside a turn.
 */
export async function routineFrames(store: MemoryStore, contextId: string): Promise<{ contextId: string; from: RoutineSource; name?: string | null }[]> {
  const [ancestors, rootId] = await Promise.all([loadAncestorIds(store, contextId), store.getRootContextId()]);
  const named = async (id: string) => (await store.getContext(id))?.name ?? null;
  return [
    { contextId, from: 'own' },
    ...(await Promise.all([...ancestors].reverse().map(async id => ({ contextId: id, from: 'inherited' as const, name: await named(id) })))),
    ...(rootId && rootId !== contextId ? [{ contextId: rootId, from: 'root' as const, name: await named(rootId) }] : []),
  ];
}
