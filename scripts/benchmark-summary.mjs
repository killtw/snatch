import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const rounds = 5;
const backends = ['node', 'rust'];
const scenes = [
  { name: 'idle', expected: 1 },
  { name: 'feeds-first', expected: 120, queued: true },
  { name: 'feeds-304', expected: 120, queued: true },
  { name: 'batch-full-text', expected: 120, queued: true },
  { name: 'dynamic-pages', expected: 12, queued: true },
  { name: 'concurrent-reads', expected: 240 },
];
const metrics = {
  success: { label: 'Success (%)', read: scene => scene.successRate, scale: 100 },
  wall: { label: 'Wall (ms)', read: scene => scene.wallMs },
  cpu: { label: 'App CPU (ms)', read: scene => scene.cpuMs?.app },
  appRss: { label: 'App peak RSS (MiB)', read: scene => scene.peakRssBytes?.app, scale: 2 ** -20 },
  combinedRss: { label: 'Combined peak RSS (MiB)', read: scene => scene.peakRssBytes?.combined, scale: 2 ** -20 },
  api: { label: 'API P95 (ms)', read: scene => scene.api?.samples > 0 ? scene.api.p95Ms : undefined },
  queue: { label: 'Queue P95 (ms)', read: scene => scene.queueCompletion?.samples > 0 ? scene.queueCompletion.p95Ms : undefined },
};
const budgets = [
  ['idle', metrics.appRss, 260],
  ['batch-full-text', metrics.cpu, 1400],
  ['batch-full-text', metrics.appRss, 460],
  ['batch-full-text', metrics.queue, 7400],
  ['dynamic-pages', metrics.combinedRss, 820],
  ['concurrent-reads', metrics.api, 7],
];

function sceneMetrics(queued) {
  return Object.values(metrics).filter(metric => metric !== metrics.queue || queued);
}

function loadReport(directory, filename, backend) {
  let report;
  try {
    report = JSON.parse(readFileSync(join(directory, filename), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('report missing');
    if (error instanceof SyntaxError) throw new Error('invalid JSON');
    throw new Error('could not read report');
  }
  if (report?.schemaVersion !== 1 || report.backend !== backend) {
    throw new Error('unexpected schema version or backend');
  }
  if (report.ok !== true || 'error' in report || 'cleanupErrors' in report) {
    throw new Error('benchmark or cleanup failed');
  }
  if (!Array.isArray(report.scenes) || report.scenes.length !== scenes.length) {
    throw new Error('expected six scenes');
  }
  const byScene = new Map(report.scenes.map(scene => [scene?.name, scene]));
  for (const { name, expected, queued } of scenes) {
    const scene = byScene.get(name);
    if (scene?.expected !== expected || scene.completed !== expected || scene.failed !== 0 ||
        scene.successRate !== 1 || 'error' in scene) {
      throw new Error(name + ': missing scene or incorrect verification counts');
    }
    for (const { label, read } of sceneMetrics(queued)) {
      const sample = read(scene);
      if (!Number.isFinite(sample) || sample < 0) throw new Error(name + ': invalid ' + label);
    }
  }
  return byScene;
}

function summarize(directory) {
  const reports = { node: [], rust: [] };
  const problems = [];
  for (const backend of backends) {
    for (let round = 1; round <= rounds; round++) {
      const filename = backend + '-' + round + '.json';
      try {
        reports[backend].push(loadReport(directory, filename, backend));
      } catch (error) {
        problems.push('- ' + filename + ': ' + error.message);
      }
    }
  }
  const lines = ['## Node vs Rust API benchmark', ''];
  if (problems.length) {
    process.exitCode = 1;
    return [...lines, 'Comparison unavailable. All five Node/Rust pairs must pass verification.', '', ...problems];
  }

  function stats(backend, name, { read, scale = 1 }) {
    const samples = reports[backend].map(report => read(report.get(name))).sort((a, b) => a - b);
    return [samples[Math.floor(rounds / 2)], samples[0], samples.at(-1)].map(sample => (sample * scale).toFixed(2));
  }

  const columns = Object.values(metrics);
  lines.push('Five alternating rounds per backend. Cells show the median (minimum to maximum) of per-round values.',
    '', '| Backend | Scenario | ' + columns.map(metric => metric.label).join(' | ') + ' |',
    '| --- | --- |' + ' ---: |'.repeat(columns.length));
  for (const { name, queued } of scenes) {
    for (const backend of backends) {
      const cells = sceneMetrics(queued).map(metric => {
        const [median, min, max] = stats(backend, name, metric);
        return median + ' (' + min + ' to ' + max + ')';
      });
      if (!queued) cells.push('N/A');
      lines.push('| ' + [backend, name, ...cells].join(' | ') + ' |');
    }
  }

  lines.push('', '### Phase 0 budget reference', '',
    'These budgets come from the historical macOS arm64 Node baseline. CI measures Linux on a hosted runner with different hardware and process sampling. Use the budgets as reference points and the same-run Node and Rust rows for comparison. CI checks correctness.',
    '', '| Scenario | Metric | Phase 0 budget | Node median | Rust median |',
    '| --- | --- | ---: | ---: | ---: |');
  for (const [name, metric, budget] of budgets) {
    const medians = backends.map(backend => stats(backend, name, metric)[0]);
    lines.push('| ' + [name, metric.label, budget, ...medians].join(' | ') + ' |');
  }
  lines.push('', 'Node polls feeds concurrently and shares Chromium through a Playwright server. Rust polls feeds serially and launches isolated Chromium per dynamic job. Sampling can miss short-lived browser processes and RSS peaks. Combined peak RSS uses the sum from each snapshot.');
  return lines;
}

if (process.argv.length !== 3) {
  console.error('Usage: node scripts/benchmark-summary.mjs <report-directory>');
  process.exitCode = 1;
} else {
  process.stdout.write(summarize(process.argv[2]).join('\n') + '\n');
}
