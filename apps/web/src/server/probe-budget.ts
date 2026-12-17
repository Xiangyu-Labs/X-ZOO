// A caller timeout alone is not cancellation. Keep each dependency slot until
// its underlying command truly settles, even when the caller has given up.
const active = new WeakMap<object, Set<string>>();
export async function boundedProbe<T>(
  dependency: object,
  name: string,
  deadline: number,
  start: () => PromiseLike<T>,
): Promise<T> {
  const ms = deadline - Date.now();
  const slots = active.get(dependency) ?? new Set<string>();
  if (ms <= 0 || slots.has(name)) throw new Error('probe unavailable');
  active.set(dependency, slots);
  slots.add(name);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(start)
        .finally(() => slots.delete(name)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
