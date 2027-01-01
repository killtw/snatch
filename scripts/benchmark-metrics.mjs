import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const sampleIntervalMs = 50;
const linux = process.platform === 'linux';
const tickMs = linux ? 1000 / Number((await exec('getconf', ['CLK_TCK'])).stdout) : undefined;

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

async function processCpu(pid, row) {
  if (!linux) return row.cpu;
  try {
    const stat = await readFile('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return (Number(fields[11]) + Number(fields[12])) * tickMs;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    return undefined;
  }
}

export async function startSampling({ appPid }) {
  const cancel = new AbortController();
  const prior = new Map();
  const cpu = { app: 0, chromium: 0 };
  const rss = { app: 0, chromium: 0, playwright: null, combined: 0 };
  let combinedPeak;
  let samples = 0;

  async function sample() {
    const rows = await snapshot();
    const totals = { app: 0, chromium: 0 };
    const tracked = [];
    for (const [pid, row] of rows) {
      let ancestor = pid;
      while (ancestor > 1 && ancestor !== appPid) {
        ancestor = rows.get(ancestor)?.parent;
      }
      if (ancestor !== appPid) continue;
      const group = pid === appPid ? 'app' : 'chromium';
      totals[group] += row.rss;
      tracked.push({ pid, group, row });
    }
    if (!rows.has(appPid)) {
      throw new Error('A benchmark service exited while sampling');
    }
    const times = await Promise.all(tracked.map(({ pid, row }) => processCpu(pid, row)));
    for (const [index, { pid, group }] of tracked.entries()) {
      const elapsed = times[index];
      if (elapsed === undefined) continue;
      if (samples > 0) cpu[group] += Math.max(0, elapsed - (prior.get(pid) ?? 0));
    }
    prior.clear();
    for (const [index, { pid }] of tracked.entries()) {
      if (times[index] !== undefined) prior.set(pid, times[index]);
    }
    for (const group of Object.keys(totals)) rss[group] = Math.max(rss[group], totals[group]);
    const combined = totals.app + totals.chromium;
    if (combined > rss.combined) {
      rss.combined = combined;
      // Use snapshot-local indexes so the report needs no process IDs or command lines.
      const indexes = new Map(tracked.map(({ pid }, index) => [pid, index]));
      combinedPeak = {
        sample: samples + 1,
        processes: tracked.map(({ pid, row }) => ({
          parent: pid === appPid ? null : indexes.get(row.parent),
          rssBytes: row.rss,
        })),
      };
    }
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
    return { samples, cpuMs: { ...cpu, playwright: null, combined: cpu.app + cpu.chromium }, peakRssBytes: rss, combinedPeak };
  };
}
