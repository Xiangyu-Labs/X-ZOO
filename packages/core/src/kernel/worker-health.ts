// Process identity is not a container name: restarting the same container
// creates a new generation. One Docker hostname is one slot. Separate queue
// and image namespaces also prevent a previous rollout lending readiness.
import type Redis from 'ioredis';

export const SCHEDULE_CHECK_MS = 60_000;

export function workerHealth(queue: string, version: string) {
  const prefix = `worker:{` + encodeURIComponent(queue) + '}';
  const release = prefix + ':' + encodeURIComponent(version);
  return {
    authority: prefix + ':authority',
    lock: prefix + ':schedule-lock',
    version,
    active: release + ':live',
    slot: (host: string) => release + ':' + encodeURIComponent(host),
    job: (id: string) => release + ':job:' + id,
    schedule: (id: string) => release + ':schedules:' + id,
    release,
  };
}

type Health = ReturnType<typeof workerHealth>;

export async function beatWorker(
  redis: Redis,
  health: Health,
  host: string,
  id: string,
  now: number,
  ttl: number,
  start = false,
) {
  const slot = health.slot(host);
  await redis.eval(
    `
 local owner=redis.call('GET',KEYS[2])
 if owner and owner~=ARGV[1] and ARGV[4]~='start' then return 0 end
 redis.call('SET',KEYS[2],ARGV[1],'PX',ARGV[3])
 redis.call('SET',KEYS[3],ARGV[2],'PX',ARGV[3])
 redis.call('ZADD',KEYS[1],ARGV[2],KEYS[2])
 redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',tonumber(ARGV[2])-tonumber(ARGV[3]))
 redis.call('PEXPIRE',KEYS[1],ARGV[3])
 return 1
 `,
    3,
    health.active,
    slot,
    slot + ':beat',
    id,
    now,
    ttl,
    start ? 'start' : 'tick',
  );
}

export async function stopWorkerBeat(redis: Redis, health: Health, host: string, id: string) {
  const slot = health.slot(host);
  await redis.eval(
    `
 redis.call('DEL',KEYS[3],KEYS[4])
 if redis.call('GET',KEYS[2])==ARGV[1] then
   redis.call('ZREM',KEYS[1],KEYS[2])
   redis.call('DEL',KEYS[2],KEYS[5])
 end
 return 1
 `,
    5,
    health.active,
    slot,
    health.job(id),
    health.schedule(id),
    slot + ':beat',
    id,
  );
}

/** Atomic, bounded read: all three proofs must come from the same live instance. */
export async function readyWorker(
  redis: Redis,
  health: Health,
  now: number,
  loopAge: number,
  jobAge: number,
) {
  return (
    (await redis.eval(
      `
 if redis.call('GET', KEYS[2])~=ARGV[5] then return 0 end
 local function fresh(key, age)
  local t=tonumber(redis.call('GET',key))
  return t and math.abs(tonumber(ARGV[1])-t)<=tonumber(age)
 end
 local slots=redis.call('ZREVRANGE',KEYS[1],0,63)
 for _,slot in ipairs(slots) do
  local id=redis.call('GET',slot)
  if id and fresh(slot..':beat',ARGV[2]) and fresh(ARGV[6]..':job:'..id,ARGV[3])
    and fresh(ARGV[6]..':schedules:'..id,ARGV[4]) then return 1 end
 end
 return 0
 `,
      2,
      health.active,
      health.authority,
      now,
      loopAge,
      jobAge,
      SCHEDULE_CHECK_MS * 2,
      health.version,
      health.release,
    )) === 1
  );
}
