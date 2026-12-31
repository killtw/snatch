import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const sampleIntervalMs = 50;

export function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return {
    samples: sorted.length,
    p50Ms: sorted[Math.ceil(sorted.length * 0.50) - 1] ?? null,
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null,
    maxMs: sorted.at(-1) ?? null,
  };
}

function cpuMs(time) {
  const [clock, seconds] = time.split('-').length === 2 ? time.split('-') : ['0', time];
  return 1000 * (Number(clock) * 86400 + seconds.split(':').reduce((total, part) => total * 60 + Number(part), 0));
}

async function snapshot() {
  const { stdout } = await exec('ps', ['-A', '-o', 'pid=,ppid=,rss=,time='], {
    env: { LC_ALL: 'C' }, timeout: 3000, maxBuffer: 4 * 1024 * 1024,
  });
  const rows = new Map();
  for (const line of stdout.trim().split('\n')) {
    const [pid, parent, rss, time] = line.trim().split(/\s+/);
    rows.set(Number(pid), { parent: Number(parent), rss: Number(rss) * 1024, cpu: cpuMs(time) });
  }
  return rows;
}

export async function startSampling(appPid, browserPid, chromiumPid) {
  const cancel = new AbortController();
  const prior = new Map();
  const cpu = { app: 0, chromium: 0, playwright: 0 };
  const rss = { app: 0, chromium: 0, playwright: 0, combined: 0 };
  let samples = 0;

  async function sample() {
    const rows = await snapshot();
    const totals = { app: 0, chromium: 0, playwright: 0 };
    for (const [pid, row] of rows) {
      let ancestor = pid;
      while (ancestor > 1 && ![appPid, browserPid, chromiumPid].includes(ancestor)) {
        ancestor = rows.get(ancestor)?.parent;
      }
      const group = ancestor === appPid ? 'app' : ancestor === chromiumPid ? 'chromium' :
        ancestor === browserPid ? 'playwright' : undefined;
      if (!group) continue;
      totals[group] += row.rss;
      if (samples > 0) cpu[group] += Math.max(0, row.cpu - (prior.get(pid) ?? 0));
    }
    if (![appPid, browserPid, chromiumPid].every(pid => rows.has(pid))) {
      throw new Error('A benchmark service exited while sampling');
    }
    prior.clear();
    for (const [pid, row] of rows) prior.set(pid, row.cpu);
    for (const group of Object.keys(totals)) rss[group] = Math.max(rss[group], totals[group]);
    rss.combined = Math.max(rss.combined, totals.app + totals.chromium + totals.playwright);
    samples++;
  }

  await sample();
  let samplingError;
  const background = (async () => {
    while (!cancel.signal.aborted) {
      await delay(sampleIntervalMs, undefined, { signal: cancel.signal }).catch(() => undefined);
      if (!cancel.signal.aborted) await sample();
    }
  })().catch(error => { samplingError = error; });

  return async () => {
    cancel.abort();
    await background;
    if (samplingError) throw samplingError;
    await sample();
    return { samples, cpuMs: { ...cpu, combined: cpu.app + cpu.chromium + cpu.playwright }, peakRssBytes: rss };
  };
}
