import type {
  EnvironmentRepositorySettings,
  EnvironmentSpec,
} from "@arriero/core";
import {
  EnvironmentCreateSchema,
  EnvironmentRepositorySettingsSchema,
  EnvironmentSpecSchema,
} from "@arriero/core";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { config } from "../config.js";
import { getEnvironmentJob } from "./repository.js";
import { environmentDirectory, environmentStagingDirectory } from "./paths.js";
import {
  environmentJobSteps,
  environmentRunner,
  environmentUvProcessEnvironment,
} from "./runner.js";

function spec(source: unknown) {
  const input = EnvironmentCreateSchema.parse({
    version: "0.24.0",
    pythonVersion: "3.12.13",
    source,
  });
  return EnvironmentSpecSchema.parse({
    ...input,
    id: "env-test-1234",
    pathCatalogEntryId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
}

const ONLINE_REPOSITORIES = EnvironmentRepositorySettingsSchema.parse({});

test("environment uv commands ignore inherited topology but retain transport and auth", () => {
  const env = environmentUvProcessEnvironment({
    PATH: "/usr/bin",
    HTTP_PROXY: "http://proxy.test",
    HTTPS_PROXY: "http://proxy.test",
    https_proxy: "http://proxy.test",
    NO_PROXY: "localhost",
    UV_CONFIG_FILE: "/tmp/host-uv.toml",
    UV_DEFAULT_INDEX: "https://unexpected.example/simple",
    UV_FIND_LINKS: "/tmp/unexpected-wheels",
    UV_INDEX: "https://second.example/simple",
    UV_INDEX_GITEA_PASSWORD: "secret",
    UV_INDEX_GITEA_USERNAME: "manager",
    UV_OFFLINE: "1",
    UV_PYTHON_DOWNLOADS_JSON_URL: "https://unexpected.example/python.json",
    UV_PYTHON_INSTALL_MIRROR: "https://unexpected.example/python",
    UV_SYSTEM_CERTS: "1",
  });

  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HTTP_PROXY, "http://proxy.test");
  assert.equal(env.HTTPS_PROXY, "http://proxy.test");
  assert.equal(env.https_proxy, "http://proxy.test");
  assert.equal(env.NO_PROXY, "localhost");
  assert.equal(env.UV_DEFAULT_INDEX, undefined);
  assert.equal(env.UV_FIND_LINKS, undefined);
  assert.equal(env.UV_INDEX, undefined);
  assert.equal(env.UV_OFFLINE, undefined);
  assert.equal(env.UV_PYTHON_DOWNLOADS_JSON_URL, undefined);
  assert.equal(env.UV_PYTHON_INSTALL_MIRROR, undefined);
  assert.equal(env.UV_INDEX_GITEA_USERNAME, "manager");
  assert.equal(env.UV_INDEX_GITEA_PASSWORD, "secret");
  assert.equal(env.UV_SYSTEM_CERTS, "1");
  assert.equal(env.UV_NO_CONFIG, "1");
  assert.equal(env.UV_CACHE_DIR, config.uvCacheDir);
  assert.equal(env.UV_PYTHON_INSTALL_DIR, config.pythonDir);
});

function repositorySettings(
  input: Partial<EnvironmentRepositorySettings>,
): EnvironmentRepositorySettings {
  return EnvironmentRepositorySettingsSchema.parse(input);
}

function ktransformersSpec(source: unknown) {
  const input = EnvironmentCreateSchema.parse({
    engine: "ktransformers",
    version: "0.6.3.post1",
    pythonVersion: "3.12",
    source,
  });
  return EnvironmentSpecSchema.parse({
    ...input,
    id: "env-kt-test-1234",
    pathCatalogEntryId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
}

function sglangSpec(source: unknown) {
  const input = EnvironmentCreateSchema.parse({
    engine: "sglang",
    version: "0.5.17",
    pythonVersion: "3.12",
    source,
  });
  return EnvironmentSpecSchema.parse({
    ...input,
    id: "env-sglang-test-1234",
    pathCatalogEntryId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
}

function installCommand(
  environment: EnvironmentSpec,
  repositories = ONLINE_REPOSITORIES,
) {
  return environmentJobSteps(
    environment,
    { kind: "uv", uv: "uv" },
    repositories,
  ).find((step) => step.name === "package-install")!.command;
}

function indexFlags(command: string[]) {
  const flags: string[] = [];
  command.forEach((token, position) => {
    if (token !== "--default-index" && token !== "--index") return;
    flags.push(token, command[position + 1]!);
  });
  return flags;
}

test("pypi environment plan pins Python, version, extras and index", () => {
  const packageIndexUrl = "https://packages.example/simple";
  const steps = environmentJobSteps(
    spec({
      kind: "pypi",
      extras: ["audio"],
    }),
    { kind: "uv", uv: "/usr/bin/uv" },
    repositorySettings({ packageIndexUrl }),
  );
  assert.deepEqual(
    steps.map((step) => step.name),
    [
      "python-install",
      "venv-create",
      "package-install",
      "freeze",
      "finalize",
      "validate",
    ],
  );
  const venv = steps.find((step) => step.name === "venv-create")!;
  assert.ok(venv.command.includes("--relocatable"));
  assert.ok(venv.command.includes("--managed-python"));
  assert.ok(venv.command.includes("--no-python-downloads"));
  const install = steps.find((step) => step.name === "package-install")!;
  assert.ok(install.command.includes("vllm[audio]==0.24.0"));
  assert.ok(install.command.includes(packageIndexUrl));
  const freeze = steps.find((step) => step.name === "freeze")!;
  assert.deepEqual(freeze.command.slice(1, 6), [
    "pip",
    "list",
    "--no-config",
    "--format",
    "freeze",
  ]);
  const validate = steps.find((step) => step.name === "validate")!;
  assert.ok(validate.command.at(-1)?.includes("import vllm"));
});

test("pypi environment plan resolves roots and dependencies from one site index", () => {
  const packageIndexUrl = "https://packages.example/simple";
  const command = installCommand(
    spec({
      kind: "pypi",
      extras: [],
    }),
    repositorySettings({ packageIndexUrl }),
  );
  assert.deepEqual(indexFlags(command), [
    "--default-index",
    "https://packages.example/simple",
  ]);
});

test("KTransformers pypi plan uses the site index for both roots", () => {
  const packageIndexUrl = "https://packages.local/simple";
  const command = installCommand(
    ktransformersSpec({
      kind: "pypi",
    }),
    repositorySettings({ packageIndexUrl }),
  );
  assert.deepEqual(indexFlags(command), ["--default-index", packageIndexUrl]);
  assert.ok(command.includes("kt-kernel==0.6.3.post1"));
  assert.ok(command.includes("sglang-kt==0.6.3.post1"));
});

test("SGLang pypi plan installs one root with extras and validates the import", () => {
  const packageIndexUrl = "https://packages.example/simple";
  const steps = environmentJobSteps(
    sglangSpec({ kind: "pypi", extras: ["all"] }),
    { kind: "uv", uv: "uv" },
    repositorySettings({ packageIndexUrl }),
  );
  const install = steps.find((step) => step.name === "package-install")!;
  assert.ok(install.command.includes("sglang[all]==0.5.17"));
  assert.ok(install.command.includes(packageIndexUrl));
  const validate = steps.find((step) => step.name === "validate")!;
  assert.ok(validate.command.at(-1)?.includes("import sglang"));
});

test("SGLang wheel plan carries hash and torch backend", () => {
  const hash = "b".repeat(64);
  const steps = environmentJobSteps(
    sglangSpec({
      kind: "wheel",
      url: "https://example/sglang.whl",
      sha256: hash,
      torchBackend: "cu128",
    }),
    { kind: "uv", uv: "uv" },
    repositorySettings({}),
  );
  const command = steps.find(
    (step) => step.name === "package-install",
  )!.command;
  assert.ok(command.includes(`https://example/sglang.whl#sha256=${hash}`));
  assert.deepEqual(command.slice(-2), ["--torch-backend", "cu128"]);
});

test("wheel environment plan carries hash and torch backend", () => {
  const hash = "a".repeat(64);
  const steps = environmentJobSteps(
    spec({
      kind: "wheel",
      url: "https://example/vllm.whl",
      sha256: hash,
      torchBackend: "cpu",
    }),
    { kind: "uv", uv: "uv" },
    repositorySettings({
      packageIndexUrl: "https://packages.example/simple",
    }),
  );
  const command = steps.find(
    (step) => step.name === "package-install",
  )!.command;
  assert.ok(command.includes(`https://example/vllm.whl#sha256=${hash}`));
  assert.ok(command.includes("https://packages.example/simple"));
  assert.deepEqual(command.slice(-2), ["--torch-backend", "cpu"]);
});

test("runtime mirror environment plan uses the configured Python mirror", () => {
  const mirror = "file:///srv/python-mirror";
  const steps = environmentJobSteps(
    spec({ kind: "pypi", extras: [] }),
    { kind: "uv", uv: "uv" },
    repositorySettings({
      packageIndexUrl: "https://packages.example/simple",
      pythonMirrorUrl: mirror,
    }),
  );

  assert.deepEqual(steps[0]?.command, [
    "uv",
    "python",
    "install",
    "--no-config",
    "--mirror",
    mirror,
    "3.12.13",
  ]);
  assert.equal(
    steps
      .find((step) => step.name === "package-install")
      ?.command.includes("--only-binary=:all:"),
    false,
  );
});

test("repository settings reject credential-bearing URLs", () => {
  assert.equal(
    EnvironmentRepositorySettingsSchema.safeParse({
      packageIndexUrl: "https://user:secret@example.com/simple",
    }).success,
    false,
  );
});

test("KTransformers PyPI plan installs both matched roots in one transaction", () => {
  const steps = environmentJobSteps(
    ktransformersSpec({
      kind: "pypi",
    }),
    { kind: "uv", uv: "/usr/bin/uv" },
    repositorySettings({
      packageIndexUrl: "https://packages.example/simple",
    }),
  );
  const installs = steps.filter((step) => step.name === "package-install");
  assert.equal(installs.length, 1);
  assert.ok(installs[0]?.command.includes("kt-kernel==0.6.3.post1"));
  assert.ok(installs[0]?.command.includes("sglang-kt==0.6.3.post1"));
  assert.ok(installs[0]?.command.includes("https://packages.example/simple"));
  const validate = steps.find((step) => step.name === "validate")!;
  assert.ok(validate.command.at(-1)?.includes("import kt_kernel"));
  assert.ok(validate.command.at(-1)?.includes("import sglang"));
  assert.ok(validate.command.at(-1)?.includes("kt_kernel_ext.CPUInfer(1)"));
  assert.ok(validate.command[0]?.endsWith("/bin/python"));
});

test("KTransformers wheel plan orders both roots and carries hashes", () => {
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  const steps = environmentJobSteps(
    ktransformersSpec({
      kind: "wheels",
      artifacts: [
        {
          distribution: "sglang-kt",
          url: "https://packages.example/sglang_kt.whl",
          sha256: b,
        },
        {
          distribution: "kt-kernel",
          url: "file:///bundle/kt_kernel.whl",
          sha256: a,
        },
      ],
      torchBackend: "cu128",
    }),
    { kind: "uv", uv: "uv" },
    repositorySettings({
      packageIndexUrl: "https://packages.example/simple",
    }),
  );
  const command = steps.find(
    (step) => step.name === "package-install",
  )!.command;
  const ktIndex = command.indexOf(`file:///bundle/kt_kernel.whl#sha256=${a}`);
  const verify = steps.find((step) => step.name === "artifact-verify");
  const localKtIndex = command.indexOf("/bundle/kt_kernel.whl");
  const sglangIndex = command.indexOf(
    `https://packages.example/sglang_kt.whl#sha256=${b}`,
  );
  assert.ok(verify);
  assert.equal(ktIndex, -1);
  assert.ok(localKtIndex > 0);
  assert.ok(sglangIndex > localKtIndex);
  assert.deepEqual(command.slice(-2), ["--torch-backend", "cu128"]);
});

test("local wheel hash mismatch fails before package installation", async () => {
  const fakeBin = mkdtempSync(join(tmpdir(), "arriero-hash-uv-"));
  const artifacts = mkdtempSync(join(tmpdir(), "arriero-wheel-artifacts-"));
  const uv = join(fakeBin, "uv");
  const ktWheel = join(artifacts, "kt_kernel-0.6.3.post1-py3-none-any.whl");
  const sglangWheel = join(artifacts, "sglang_kt-0.6.3.post1-py3-none-any.whl");
  writeFileSync(ktWheel, "not the expected wheel");
  writeFileSync(sglangWheel, "also not the expected wheel");
  writeFileSync(
    uv,
    [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then echo "uv 0.11.16"; exit 0; fi',
      'if [ "$1" = "python" ]; then exit 0; fi',
      'if [ "$1" = "venv" ]; then',
      "  for last; do :; done",
      '  mkdir -p "$last/bin"',
      "  exit 0",
      "fi",
      "exit 99",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const environment = EnvironmentSpecSchema.parse({
    ...ktransformersSpec({
      kind: "wheels",
      artifacts: [
        {
          distribution: "kt-kernel",
          url: pathToFileURL(ktWheel).href,
          sha256: "a".repeat(64),
        },
        {
          distribution: "sglang-kt",
          url: pathToFileURL(sglangWheel).href,
          sha256: "b".repeat(64),
        },
      ],
      torchBackend: null,
    }),
    id: "env-kt-hash-test-1234",
  });
  rmSync(environmentDirectory(environment), { recursive: true, force: true });
  rmSync(environmentStagingDirectory(environment), {
    recursive: true,
    force: true,
  });
  const previousPath = process.env.PATH;
  process.env.PATH = `${fakeBin}${delimiter}${previousPath ?? ""}`;
  try {
    const started = environmentRunner.start(environment, { kind: "uv", uv });
    let job = getEnvironmentJob(started.id);
    for (
      let attempt = 0;
      attempt < 200 && job?.status === "running";
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      job = getEnvironmentJob(started.id);
    }
    assert.equal(job?.status, "failed");
    assert.match(job?.error ?? "", /wheel SHA-256 mismatch/);
    assert.equal(
      job?.steps.find((step) => step.name === "artifact-verify")?.status,
      "failed",
    );
    assert.equal(
      job?.steps.find((step) => step.name === "package-install")?.status,
      "pending",
    );
    assert.equal(existsSync(environmentDirectory(environment)), false);
    assert.equal(existsSync(environmentStagingDirectory(environment)), false);
  } finally {
    process.env.PATH = previousPath;
    rmSync(fakeBin, { recursive: true, force: true });
    rmSync(artifacts, { recursive: true, force: true });
  }
});

test("KTransformers source requires one wheel for each root distribution", () => {
  const invalid = EnvironmentCreateSchema.safeParse({
    engine: "ktransformers",
    version: "0.6.3.post1",
    source: {
      kind: "wheels",
      artifacts: [
        {
          distribution: "kt-kernel",
          url: "file:///bundle/a.whl",
        },
        {
          distribution: "kt-kernel",
          url: "file:///bundle/b.whl",
        },
      ],
      torchBackend: null,
    },
  });
  assert.equal(invalid.success, false);
});

test("KTransformers schema narrows Python and accelerator variants", () => {
  assert.equal(
    EnvironmentCreateSchema.safeParse({
      engine: "ktransformers",
      version: "0.6.3.post1",
      pythonVersion: "3.10",
    }).success,
    false,
  );
  assert.equal(
    EnvironmentCreateSchema.safeParse({
      engine: "ktransformers",
      version: "0.6.3.post1",
      variant: "rocm",
    }).success,
    false,
  );
});

test("failed matched-root install removes KTransformers staging transaction", async () => {
  const fakeBin = mkdtempSync(join(tmpdir(), "arriero-fake-uv-"));
  const uv = join(fakeBin, "uv");
  writeFileSync(
    uv,
    [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then echo "uv 0.11.16"; exit 0; fi',
      'if [ "$1" = "python" ]; then exit 0; fi',
      'if [ "$1" = "venv" ]; then',
      "  for last; do :; done",
      '  mkdir -p "$last/bin"',
      '  printf "#!/bin/sh\\nexit 0\\n" > "$last/bin/python"',
      '  chmod +x "$last/bin/python"',
      "  exit 0",
      "fi",
      'if [ "$1" = "pip" ] && [ "$2" = "install" ]; then exit 7; fi',
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const environment = ktransformersSpec({ kind: "pypi" });
  rmSync(environmentDirectory(environment), { recursive: true, force: true });
  rmSync(environmentStagingDirectory(environment), {
    recursive: true,
    force: true,
  });
  const previousPath = process.env.PATH;
  process.env.PATH = `${fakeBin}${delimiter}${previousPath ?? ""}`;
  try {
    const started = environmentRunner.start(environment, { kind: "uv", uv });
    let job = getEnvironmentJob(started.id);
    for (
      let attempt = 0;
      attempt < 200 && job?.status === "running";
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      job = getEnvironmentJob(started.id);
    }
    assert.equal(job?.status, "failed");
    assert.equal(
      job?.steps.find((step) => step.name === "package-install")?.exitCode,
      7,
    );
    assert.equal(existsSync(environmentDirectory(environment)), false);
    assert.equal(existsSync(environmentStagingDirectory(environment)), false);
  } finally {
    process.env.PATH = previousPath;
    rmSync(fakeBin, { recursive: true, force: true });
  }
});

test("canceling KTransformers install removes staging and publishes nothing", async () => {
  const fakeBin = mkdtempSync(join(tmpdir(), "arriero-slow-uv-"));
  const uv = join(fakeBin, "uv");
  writeFileSync(
    uv,
    [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then echo "uv 0.11.16"; exit 0; fi',
      'if [ "$1" = "python" ]; then exit 0; fi',
      'if [ "$1" = "venv" ]; then',
      "  for last; do :; done",
      '  mkdir -p "$last/bin"',
      '  printf "#!/bin/sh\\nexit 0\\n" > "$last/bin/python"',
      '  chmod +x "$last/bin/python"',
      "  exit 0",
      "fi",
      'if [ "$1" = "pip" ] && [ "$2" = "install" ]; then sleep 30; fi',
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const environment = EnvironmentSpecSchema.parse({
    ...ktransformersSpec({ kind: "pypi" }),
    id: "env-kt-cancel-1234",
  });
  rmSync(environmentDirectory(environment), { recursive: true, force: true });
  rmSync(environmentStagingDirectory(environment), {
    recursive: true,
    force: true,
  });
  const previousPath = process.env.PATH;
  process.env.PATH = `${fakeBin}${delimiter}${previousPath ?? ""}`;
  try {
    const started = environmentRunner.start(environment, { kind: "uv", uv });
    let job = getEnvironmentJob(started.id);
    for (
      let attempt = 0;
      attempt < 200 && job?.currentStep !== "package-install";
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      job = getEnvironmentJob(started.id);
    }
    assert.equal(job?.currentStep, "package-install");
    environmentRunner.cancel(started.id);
    await environmentRunner.shutdown();
    job = getEnvironmentJob(started.id);
    assert.equal(job?.status, "canceled");
    assert.equal(existsSync(environmentDirectory(environment)), false);
    assert.equal(existsSync(environmentStagingDirectory(environment)), false);
  } finally {
    process.env.PATH = previousPath;
    rmSync(fakeBin, { recursive: true, force: true });
  }
});
