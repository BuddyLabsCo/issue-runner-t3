import timers from "node:timers/promises";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";

const sleep = timers.setTimeout;
let poll = 0;
timers.setTimeout = async (ms, value, options) => {
  if (![5000, 10000].includes(ms)) return sleep(ms, value, options);
  const current = ++poll;
  const directory = process.env.OBSERVER_CLOCK;
  const marker = join(directory, `sleep-${current}`);
  writeFileSync(marker + ".tmp", String(ms));
  renameSync(marker + ".tmp", marker);
  while (!existsSync(join(directory, `advance-${current}`))) {
    await sleep(20, undefined, options);
  }
  return value;
};
syncBuiltinESMExports();
