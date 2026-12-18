import { AsyncLocalStorage } from "node:async_hooks";

// Per-call stage timings. A trace is opened by a composite tool (goal, read,
// run_steps, batch, replay) and closed when that tool returns. Nested helpers
// only add samples. Nothing here changes control flow; a broken clock never
// affects a result.

export interface StageTiming {
	count: number;
	ms: number;
}

export interface TimingSnapshot {
	total_ms: number;
	stages: Record<string, StageTiming>;
}

interface Trace {
	started: number;
	stages: Map<string, StageTiming>;
}

const storage = new AsyncLocalStorage<Trace>();

const round = (value: number): number => Math.round(value * 100) / 100;

function add(trace: Trace | undefined, stage: string, ms: number): void {
	if (!trace || !Number.isFinite(ms) || ms < 0) return;
	const current = trace.stages.get(stage);
	if (current) {
		current.count++;
		current.ms += ms;
	} else {
		trace.stages.set(stage, { count: 1, ms });
	}
}

/** Add one measured sample to the active trace, if a composite call opened one. */
export function recordTiming(stage: string, ms: number): void {
	add(storage.getStore(), stage, ms);
}

export function timedSync<T>(stage: string, fn: () => T): T {
	const trace = storage.getStore();
	if (!trace) return fn();
	const started = performance.now();
	try {
		return fn();
	} finally {
		add(trace, stage, performance.now() - started);
	}
}

export async function timed<T>(stage: string, fn: () => Promise<T>): Promise<T> {
	const trace = storage.getStore();
	if (!trace) return fn();
	const started = performance.now();
	try {
		return await fn();
	} finally {
		add(trace, stage, performance.now() - started);
	}
}

export interface RunnableWithTimings<T> {
	value: T;
	timings?: TimingSnapshot;
}

/**
 * Run a composite call as the root of a trace. A nested call reuses the outer
 * trace so its samples roll up into one result instead of overwriting it.
 */
export async function withTimings<T>(fn: () => Promise<T>): Promise<RunnableWithTimings<T>> {
	if (storage.getStore()) return { value: await fn() };
	const trace: Trace = { started: performance.now(), stages: new Map() };
	const value = await storage.run(trace, fn);
	const stages: Record<string, StageTiming> = {};
	for (const [stage, sample] of [...trace.stages].sort(([a], [b]) => a.localeCompare(b))) {
		stages[stage] = { count: sample.count, ms: round(sample.ms) };
	}
	return { value, timings: { total_ms: round(performance.now() - trace.started), stages } };
}

/** Merge a trace snapshot into a result's details without touching its content. */
export function attachTimings<T extends { details?: Record<string, unknown>; structuredContent?: Record<string, unknown> }>(
	result: T,
	timings: TimingSnapshot | undefined,
): T {
	if (!timings || !result || typeof result !== "object") return result;
	const details = { ...(result.details ?? {}), timings_ms: timings };
	return {
		...result,
		details,
		...(result.structuredContent !== undefined && { structuredContent: details }),
	};
}
