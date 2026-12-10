import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const bundle = fileURLToPath(new URL("../", import.meta.url));
const packageRoot = realpathSync.native(resolve(bundle, "../.."));
const manifest = JSON.parse(
  readFileSync(join(packageRoot, "package.json"), "utf8"),
);
const coreRoot = fileURLToPath(
  new URL("../", import.meta.resolve("issue-runner-core/cli")),
);
const core = JSON.parse(readFileSync(join(coreRoot, "package.json"), "utf8"));
const versions = { version: manifest.version, coreVersion: core.version };
const marker = "bundle-version.json";

function contents(directory) {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory())
    return null;
  return Object.fromEntries(
    readdirSync(directory, { recursive: true, withFileTypes: true }).map(
      (entry) => {
        const path = join(entry.parentPath, entry.name);
        return [
          relative(directory, path),
          entry.isFile()
            ? readFileSync(path)
            : entry.isDirectory()
              ? "directory"
              : "unsupported",
        ];
      },
    ),
  );
}

function replaceBundle(skillDirectory, versionMarker) {
  mkdirSync(dirname(skillDirectory), { recursive: true });
  const destination = join(
    realpathSync.native(dirname(skillDirectory)),
    basename(skillDirectory),
  );
  const fromPackage = relative(packageRoot, destination);
  if (
    !isAbsolute(fromPackage) &&
    fromPackage !== ".." &&
    !fromPackage.startsWith(".." + sep)
  )
    throw new Error("Do not replace the npm package's own Skill bundle.");
  const existing = lstatSync(destination, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory())
    throw new Error(
      "The active Skill must be a directory, not a symbolic link or file.",
    );
  const staging = mkdtempSync(
    join(dirname(destination), ".issue-runner-skill-"),
  );
  const next = join(staging, "next");
  const previous = join(staging, "previous");
  try {
    cpSync(bundle, next, { recursive: true });
    writeFileSync(join(next, marker), versionMarker);
    if (existing) renameSync(destination, previous);
    try {
      renameSync(next, destination);
    } catch (error) {
      if (existing) renameSync(previous, destination);
      throw error;
    }
    rmSync(previous, { recursive: true, force: true });
  } finally {
    // If rollback fails, leave the previous bundle available for recovery.
    if (!lstatSync(previous, { throwIfNoEntry: false }))
      rmSync(staging, { recursive: true, force: true });
  }
}

function install({ skillDirectory, approvedVersion, runnerStopped }) {
  if (
    !isAbsolute(skillDirectory) ||
    basename(skillDirectory) !== "issue-runner-t3"
  )
    throw new Error(
      "Specify the absolute active issue-runner-t3 Skill directory.",
    );
  if (manifest.dependencies["issue-runner-core"] !== core.version)
    throw new Error("Installed Core does not match the Runner dependency.");
  const expected = {
    ...contents(bundle),
    [marker]: Buffer.from(JSON.stringify(versions) + "\n"),
  };
  const result = () => ({
    ...versions,
    matches: isDeepStrictEqual(contents(skillDirectory), expected),
  });
  if (approvedVersion === undefined && runnerStopped === undefined)
    return result();
  if (approvedVersion !== manifest.version || runnerStopped !== true)
    throw new Error(
      "Approve the exact installed version and confirm Runner has stopped.",
    );
  if (result().matches) return result();

  replaceBundle(skillDirectory, expected[marker]);
  return result();
}

try {
  const request = JSON.parse(readFileSync(process.argv[2] ?? 0, "utf8"));
  console.log(JSON.stringify(install(request), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
