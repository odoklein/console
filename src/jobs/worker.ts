import { runBuildOnce } from '../builds.ts';
import { errorFields, log } from '../log.ts';
import type { Platform } from '../platform.ts';
import { rolloutAfterJob } from '../rollouts.ts';
import { runJob } from './handlers.ts';
import { claim } from './queue.ts';

/** Claims and runs one job. Returns false when the queue had nothing runnable. */
export async function runOnce(p: Platform): Promise<boolean> {
  const job = await claim(p.sql);
  if (!job) return false;
  log.info('job.start', { id: job.id, kind: job.kind, agency: job.agencyId, attempt: job.attempts });
  const status = await runJob(p, job);
  log.info('job.end', { id: job.id, kind: job.kind, status });
  // A fleet rollout starts its next agency (or stops) here.
  await rolloutAfterJob(p, job, status).catch((err) => log.error('rollout.advance_failed', { job: job.id, ...errorFields(err) }));
  return true;
}

export function startWorker(p: Platform, opts: { concurrency: number; idleMs?: number }) {
  let stopping = false;
  const sleepers = new Set<() => void>();
  const idleMs = opts.idleMs ?? 2_000;

  async function loop(name: string, once: () => Promise<boolean>) {
    while (!stopping) {
      let worked = false;
      try {
        worked = await once();
      } catch (err) {
        log.error('worker.error', { loop: name, ...errorFields(err) });
      }
      if (!worked && !stopping)
        await new Promise<void>((r) => {
          const wake = () => (sleepers.delete(wake), r());
          sleepers.add(wake);
          setTimeout(wake, idleMs);
        });
    }
  }
  const loops = Array.from({ length: opts.concurrency }, (_, i) => loop(`jobs-${i}`, () => runOnce(p)));
  // Image builds get their own loop: a 15-minute build must not hold a slot the rollout's upgrades need.
  loops.push(loop('builds', () => runBuildOnce(p)));
  const wakeAll = () => {
    for (const wake of [...sleepers]) wake();
  };
  return {
    kick: wakeAll,
    async stop() {
      stopping = true;
      wakeAll();
      await Promise.all(loops);
    },
  };
}
