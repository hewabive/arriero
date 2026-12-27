import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync, statfsSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";

function count(value) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error("Invalid update space measurement");
  return value;
}

function destination(path) {
  if (!isAbsolute(path)) throw new Error("Expected absolute update storage");
  let existing = path;
  let stat;
  while (
    !(stat = lstatSync(existing, { throwIfNoEntry: false, bigint: true }))
  ) {
    if (existing === dirname(existing))
      throw new Error("Missing update storage");
    existing = dirname(existing);
  }
  if (!stat.isDirectory() || realpathSync(existing) !== existing)
    throw new Error("Unsafe update storage " + existing);
  const fs = statfsSync(existing, { bigint: true });
  if (fs.bsize <= 0n) throw new Error("Unknown block size at " + existing);
  return {
    device: String(stat.dev),
    block: count(Number(fs.bsize)),
    availableBytes: count(Number(fs.bavail * fs.bsize)),
    availableInodes: fs.files > 0n ? count(Number(fs.ffree)) : null,
  };
}

function budget(costs) {
  const devices = new Map();
  for (const { purpose, path, bytes, entries, copies = 1 } of costs) {
    const { device, block, availableBytes, availableInodes } =
      destination(path);
    const row = devices.get(device) ?? {
      device,
      availableBytes,
      availableInodes,
      requiredBytes: 16 * 1024 * 1024,
      requiredInodes: 128,
      allocations: [],
    };
    row.availableBytes = Math.min(row.availableBytes, availableBytes);
    if (availableInodes !== null)
      row.availableInodes = Math.min(
        row.availableInodes ?? availableInodes,
        availableInodes,
      );
    const requiredInodes = count(entries * copies);
    const requiredBytes = count(bytes * copies + block * requiredInodes);
    row.requiredBytes = count(row.requiredBytes + requiredBytes);
    row.requiredInodes = count(row.requiredInodes + requiredInodes);
    row.allocations.push({
      purpose,
      path,
      copies,
      requiredBytes,
      requiredInodes,
    });
    devices.set(device, row);
  }
  return [...devices.values()];
}

export function requireSpace(rows) {
  for (const row of rows) {
    const { requiredBytes, availableBytes, requiredInodes, availableInodes } =
      row;
    if (
      requiredBytes > availableBytes ||
      (availableInodes !== null && requiredInodes > availableInodes)
    ) {
      const paths = row.allocations.map(
        ({ purpose, path }) => purpose + " at " + path,
      );
      throw new Error(
        "Insufficient update space for " +
          paths.join(", ") +
          ". Required " +
          requiredBytes +
          " bytes and " +
          requiredInodes +
          " inodes, available " +
          availableBytes +
          " bytes and " +
          (availableInodes ?? "unreported") +
          " inodes",
      );
    }
  }
}

function measure(root, host) {
  const seen = new Set();
  let bytes = 0;
  let entries = 0;
  function walk(path) {
    const stat = lstatSync(path, { bigint: true });
    if (stat.isDirectory()) {
      entries++;
      for (const child of readdirSync(path)) walk(join(path, child));
      return;
    }
    if (host?.preserveLinks && stat.isFile() && stat.nlink > 1n) {
      const key = stat.dev + "/" + stat.ino;
      if (seen.has(key)) return;
      seen.add(key);
    }
    if (
      !stat.isFile() &&
      !(
        stat.isSymbolicLink() &&
        (!host ||
          (host.linkDirectory &&
            path.startsWith(join(root, host.linkDirectory) + sep)))
      )
    )
      throw new Error("Unsupported storage entry " + path);
    bytes = count(bytes + Number(stat.size));
    entries++;
  }
  walk(root);
  return { bytes, entries };
}

function fileSize(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return 0;
  if (!stat.isFile()) throw new Error("Expected regular file " + path);
  return count(stat.size);
}

export function maintenanceCosts(
  ctx,
  host,
  copies,
  source = ctx.paths.dataDir,
) {
  const data = ctx.paths.dataDir;
  const parent = dirname(data);
  if (lstatSync(data).dev !== lstatSync(parent).dev)
    throw new Error(
      "Recovery requires a data directory on the same filesystem as its parent",
    );
  const size = measure(source, host);
  const costs = [
    { purpose: "journal", path: ctx.control, bytes: 0, entries: 2 },
    { purpose: "recovery", path: parent, ...size },
  ];
  if (copies > 0) {
    const backups = join(ctx.control, "backups");
    const database = join(data, host.app + ".db");
    costs.push(
      {
        purpose: "backups",
        path: backups,
        copies,
        bytes: size.bytes + fileSize(join(ctx.home, ".env")),
        entries: size.entries + 2,
      },
      {
        purpose: "SQLite check",
        path: backups,
        bytes:
          fileSize(database) +
          fileSize(database + "-wal") +
          fileSize(database + "-shm"),
        entries: 3,
      },
    );
  }
  return costs;
}

export function maintenanceSpace(ctx, host, copies, source) {
  return budget(maintenanceCosts(ctx, host, copies, source));
}

function buildInputs(root) {
  const modules = join(root, "node_modules");
  const dependencies = lstatSync(modules, { throwIfNoEntry: false })
    ? measure(modules)
    : { bytes: 0, entries: 0 };
  let bytes = dependencies.bytes;
  let entries = dependencies.entries;
  for (const parent of ["apps", "packages"]) {
    const path = join(root, parent);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const item of readdirSync(path, { withFileTypes: true })) {
      if (!item.isDirectory()) continue;
      for (const name of ["dist", "node_modules"]) {
        const dir = join(path, item.name, name);
        if (!lstatSync(dir, { throwIfNoEntry: false })) continue;
        const size = measure(dir);
        bytes += size.bytes;
        entries += size.entries;
        if (name === "node_modules") {
          dependencies.bytes += size.bytes;
          dependencies.entries += size.entries;
        }
      }
    }
  }
  return { bytes, entries, dependencies };
}

function sourceSize(commit) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("Expected full commit");
  const tree = execFileSync(
    "git",
    ["--no-replace-objects", "--no-optional-locks", "ls-tree", "-rltz", commit],
    {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
    },
  );
  let bytes = 0,
    entries = 0;
  for (const line of tree.split("\0")) {
    if (!line) continue;
    const size = /^\d+ (?:tree|blob) [a-f0-9]{40} +(-|\d+)\t/.exec(line)?.[1];
    if (!size) throw new Error("Unsupported Git tree at " + commit);
    if (size !== "-") bytes += Number(size);
    entries++;
  }
  return { bytes, entries };
}

function profile(root, commits) {
  const build = buildInputs(root);
  return commits.map((commit) => {
    const source = sourceSize(commit);
    return {
      bytes: source.bytes * 2 + build.bytes,
      entries: source.entries * 2 + build.entries,
      dependencies: build.dependencies,
    };
  });
}

function preparationSpace(
  { directory, store, offline, maintenance, steps, inPlace, snapshot },
  remaining,
) {
  let bytes = 0,
    entries = 0;
  for (const release of remaining) {
    bytes += release.bytes;
    entries += release.entries;
  }
  const costs = [
    {
      purpose: inPlace ? "in-place build" : "staged releases",
      path: directory,
      bytes,
      entries,
    },
  ];
  if (snapshot) {
    const { database, path } = snapshot;
    costs.push({
      purpose: "database backup",
      path,
      entries: 1,
      bytes: fileSize(database) + fileSize(database + "-wal"),
    });
  }
  if (!offline)
    costs.push({
      purpose: "package store",
      path: store,
      copies: remaining.length,
      ...remaining[0].dependencies,
    });
  for (const cost of maintenance ?? [])
    costs.push(cost.copies ? { ...cost, copies: steps } : cost);
  return budget(costs);
}

function inPlaceRequest({ target, offline, snapshot }) {
  const root = process.cwd();
  const store = offline
    ? undefined
    : execFileSync("pnpm", ["store", "path"], {
        encoding: "utf8",
        timeout: 15000,
        stdio: ["ignore", "pipe", "inherit"],
      }).trim();
  return {
    inPlace: true,
    root,
    directory: root,
    store,
    offline,
    snapshot,
    commits: [target],
  };
}

if (
  import.meta.main ??
  (process.argv[1] === "-" || process.argv[1] === import.meta.filename)
) {
  try {
    const input = JSON.parse(process.argv[2]);
    const request = input.inPlace ? inPlaceRequest(input) : input;
    const remaining =
      request.remaining ?? profile(request.root, request.commits);
    const space = preparationSpace(request, remaining);
    requireSpace(space);
    console.log(
      JSON.stringify(input.inPlace ? { space } : { space, remaining }),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
