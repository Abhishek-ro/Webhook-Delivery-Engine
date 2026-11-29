import { execa } from 'execa';
import { redis } from '../../src/redis/client.js';

// Thin execa wrappers around `docker compose` — every chaos scenario is
// "do one of these to a live container, then check the system recovered."
// All of them assume the stack is already up (`docker compose up`).

/** SIGKILL — simulates a hard crash, not a graceful shutdown. */
export async function killService(name: string): Promise<void> {
  await execa('docker', ['compose', 'kill', name]);
}

/** Resumes a container that was killed or stopped (not a fresh `up` — same container, same data). */
export async function startService(name: string): Promise<void> {
  await execa('docker', ['compose', 'start', name]);
}

/** cgroup freezer — stops the process without killing it. The stall injector: simulates a GC pause / frozen container, not a crash. */
export async function pauseService(name: string): Promise<void> {
  await execa('docker', ['compose', 'pause', name]);
}

export async function unpause(name: string): Promise<void> {
  await execa('docker', ['compose', 'unpause', name]);
}

/**
 * Plain `docker pause/unpause <container id>` rather than the
 * compose-service-name variants above — needed once a scenario has more
 * than one container for the same service (stall-job.test.ts pauses one
 * specific replica, then scales up a second), where `docker compose
 * pause/unpause <service>` would ambiguously target all of them.
 */
export async function pauseContainer(containerId: string): Promise<void> {
  await execa('docker', ['pause', containerId]);
}

export async function unpauseContainer(containerId: string): Promise<void> {
  await execa('docker', ['unpause', containerId]);
}

/**
 * Imperatively overrides docker-compose.yml's `deploy.replicas` for the
 * named service. Used by stall-job.test.ts to deterministically control
 * which container ends up holding a given job — with the declared 2
 * replicas there's no way to know which one BullMQ assigned it to.
 * Callers are responsible for scaling back to the normal replica count
 * (worker: 2) once done, since other tests assume it.
 *
 * --no-recreate: don't touch existing containers that already match the
 * service spec — only create new ones (scale up) or stop extras (scale
 * down). This is critical for the stall scenario where one container is
 * paused: `docker compose up` would otherwise try to restart the paused
 * container (config check triggers a "Restart" action), which Docker
 * refuses with "cannot start a paused container".
 */
export async function scaleService(name: string, count: number): Promise<void> {
  await execa('docker', ['compose', 'up', '-d', '--scale', `${name}=${count}`, '--no-recreate', name]);
}

/** Lists this service's container IDs, in whatever order `docker compose ps` returns them. */
export async function serviceContainerIds(name: string): Promise<string[]> {
  const { stdout } = await execa('docker', ['compose', 'ps', '-q', name]);
  return stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Uses the app's own Redis connection rather than `docker compose exec
 * redis redis-cli FLUSHALL` — same effect (this stack uses a single Redis
 * DB), one fewer subprocess, and it's already connected.
 */
export async function flushRedis(): Promise<void> {
  await redis.flushdb();
}
