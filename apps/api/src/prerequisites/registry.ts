import {
  type HostPackageManager,
  type PrerequisiteCheckKind,
  type PrerequisiteSeverity,
  type PrerequisiteStatus,
} from "@arriero/core";
import { existsSync } from "node:fs";
import koffi from "koffi";

import { shellQuote } from "../utils/shell.js";
import { detectNumaBind } from "../numa/capability.js";
import type { OsRelease } from "../system/os-release.js";
import {
  installCommandPrefix,
  packageManagerForOsRelease,
} from "../system/os-release.js";
import {
  findHeader,
  findExecutableInPath,
  probeAnyExecutable,
  probePkgConfigModule,
} from "../system/tool-probe.js";
import {
  type DisplayPciInventory,
  displayPciInventoryUsesVfio,
} from "../system/pci-inventory.js";
import type { NvidiaTelemetryStatus } from "../nvidia/telemetry.js";
import { probeOpensslDevelopmentFiles } from "./openssl.js";

export type PrerequisiteUsage = {
  cudaBuild: boolean;
  httpsFeatures: boolean;
  numaBind: boolean;
  numaInterleave: boolean;
  pythonEngines: boolean;
  sglangEngines: boolean;
};

export type PrerequisiteProbeContext = {
  env: NodeJS.ProcessEnv;
  packageIndexUrl: string | null;
  searchDirectories: string[];
  usage: PrerequisiteUsage;
  nvidiaPci: DisplayPciInventory;
  amdPci: DisplayPciInventory;
  rocmDeviceAvailable: boolean;
  numaMultiNode: boolean;
  nvidiaTelemetryStatus: () => NvidiaTelemetryStatus;
};

export type PrerequisiteProbeOutcome = {
  status: PrerequisiteStatus;
  detail: string | null;
  version: string | null;
  remediationAvailable?: boolean;
};

type PrerequisiteCommandSource =
  | string[]
  | ((release: OsRelease, context: PrerequisiteProbeContext) => string[]);

export type PrerequisiteDefinition = {
  id: string;
  group: string;
  title: string;
  kind: PrerequisiteCheckKind;
  severity:
    | PrerequisiteSeverity
    | ((usage: PrerequisiteUsage) => PrerequisiteSeverity);
  blocks: string[];
  impact: string;
  packages: Partial<Record<HostPackageManager, string[]>>;
  commands: PrerequisiteCommandSource;
  installCommands?: PrerequisiteCommandSource;
  includeInInstallPlan?: boolean;
  requiresRebootAfterInstall?: boolean;
  applies?: (context: PrerequisiteProbeContext) => boolean;
  docPath: string | null;
  note: string | null;
  probe: (
    context: PrerequisiteProbeContext,
  ) => Promise<PrerequisiteProbeOutcome>;
};

export type PrerequisiteGroupDefinition = {
  id: string;
  title: string;
  description: string;
};

export const prerequisiteGroups: PrerequisiteGroupDefinition[] = [
  {
    id: "build",
    title: "llama.cpp source builds",
    description:
      "Toolchain used by the Build page to configure and compile llama-server from source",
  },
  {
    id: "cuda",
    title: "NVIDIA GPU offload",
    description:
      "CUDA toolkit and NVIDIA driver support for GPU builds and accelerator telemetry",
  },
  {
    id: "numa",
    title: "NUMA placement",
    description:
      "Host support for pinning and interleaving instance memory across NUMA nodes",
  },
  {
    id: "python-engines",
    title: "Python inference engines",
    description:
      "Tooling and host libraries for uv-managed inference environments",
  },
];

function executableProbe(
  names: string[],
  versionArgs: string[] | null = ["--version"],
) {
  return async (
    context: PrerequisiteProbeContext,
  ): Promise<PrerequisiteProbeOutcome> => {
    const probe = await probeAnyExecutable(names, {
      env: context.env,
      extraDirectories: context.searchDirectories,
      versionArgs,
    });
    if (!probe.found) {
      return { status: "missing", detail: null, version: null };
    }
    return {
      status: probe.inPath ? "ok" : "out-of-path",
      detail: probe.found,
      version: probe.version,
    };
  };
}

function devicePresenceProbe(path: string) {
  return async (): Promise<PrerequisiteProbeOutcome> => ({
    status: existsSync(path) ? "ok" : "missing",
    detail: path,
    version: null,
  });
}

const NVIDIA_RHEL_FAMILY_IDS = new Set(["rhel", "rocky", "almalinux", "ol"]);

function nvidiaCudaRepoCommands(
  release: OsRelease,
  architecture: NodeJS.Architecture,
): string[] {
  if (architecture !== "x64") {
    return [];
  }

  const majorVersion = release.versionId?.split(".")[0];
  if (!majorVersion || !/^\d+$/.test(majorVersion)) {
    return [];
  }

  const fedora = release.id === "fedora";
  if (!fedora && !NVIDIA_RHEL_FAMILY_IDS.has(release.id ?? "")) {
    return [];
  }

  const repository = fedora ? `fedora${majorVersion}` : `rhel${majorVersion}`;
  const repositoryUrl =
    `https://developer.download.nvidia.com/compute/cuda/repos/${repository}` +
    `/x86_64/cuda-${repository}.repo`;
  return [
    fedora
      ? `sudo dnf config-manager addrepo --from-repofile=${repositoryUrl}`
      : `sudo dnf config-manager --add-repo ${repositoryUrl}`,
    "sudo dnf clean expire-cache",
  ];
}

const UBUNTU_NVIDIA_UTILS_PACKAGE_COMMANDS = [
  "nvidia_utils_package=\"$(ubuntu-drivers list --gpgpu --recommended | sed -nE 's/^nvidia-driver-([0-9]+(-server)?)(-open)?([[:space:]].*)?$/nvidia-utils-\\1/p' | head -n 1)\"",
  'test -n "$nvidia_utils_package"',
];

const UBUNTU_NVIDIA_UTILS_INSTALL_COMMAND =
  'sudo apt-get install -y "$nvidia_utils_package"';

const NVIDIA_DNF_USERSPACE_COMMAND = "sudo dnf install -y nvidia-driver-cuda";
const ALMALINUX_NVIDIA_REPOSITORY_COMMAND =
  "(rpm -q almalinux-release-nvidia-driver >/dev/null 2>&1 || sudo dnf install -y almalinux-release-nvidia-driver)";
const ALMALINUX_NVIDIA_DRIVER_COMMAND =
  "sudo dnf install -y --nobest nvidia-open-kmod nvidia-driver nvidia-driver-cuda";
const ALMALINUX_NVIDIA_USERSPACE_COMMAND =
  "sudo dnf install -y --nobest nvidia-driver-cuda";

function isUbuntuFamily(release: OsRelease): boolean {
  return release.id === "ubuntu" || release.idLike.includes("ubuntu");
}

function isRocky9(release: OsRelease): boolean {
  return release.id === "rocky" && release.versionId?.split(".")[0] === "9";
}

function isAlmaLinux9(release: OsRelease): boolean {
  return release.id === "almalinux" && release.versionId?.split(".")[0] === "9";
}

function isAlmaLinuxNvidiaArchitecture(
  architecture: NodeJS.Architecture,
): boolean {
  return architecture === "x64" || architecture === "arm64";
}

export function nvidiaDriverInstallCommands(
  release: OsRelease,
  architecture: NodeJS.Architecture = process.arch,
): string[] {
  if (isUbuntuFamily(release)) {
    return [
      ...UBUNTU_NVIDIA_UTILS_PACKAGE_COMMANDS,
      "sudo ubuntu-drivers install --gpgpu",
      UBUNTU_NVIDIA_UTILS_INSTALL_COMMAND,
    ];
  }

  if (isAlmaLinux9(release) && isAlmaLinuxNvidiaArchitecture(architecture)) {
    return [
      ALMALINUX_NVIDIA_REPOSITORY_COMMAND,
      ALMALINUX_NVIDIA_DRIVER_COMMAND,
    ];
  }

  if (!isRocky9(release)) {
    return [];
  }
  const repoCommands = nvidiaCudaRepoCommands(release, architecture);
  if (repoCommands.length === 0) {
    return [];
  }

  return [
    "sudo dnf config-manager --set-enabled crb",
    "sudo dnf install -y epel-release kernel-devel-matched kernel-headers",
    ...repoCommands,
    "sudo dnf install -y nvidia-driver-assistant",
    "nvidia-driver-assistant --install",
    NVIDIA_DNF_USERSPACE_COMMAND,
  ];
}

export function nvidiaSmiInstallCommands(
  release: OsRelease,
  architecture: NodeJS.Architecture = process.arch,
): string[] {
  if (isUbuntuFamily(release)) {
    return [
      ...UBUNTU_NVIDIA_UTILS_PACKAGE_COMMANDS,
      UBUNTU_NVIDIA_UTILS_INSTALL_COMMAND,
    ];
  }
  if (isAlmaLinux9(release) && isAlmaLinuxNvidiaArchitecture(architecture)) {
    return [
      ALMALINUX_NVIDIA_REPOSITORY_COMMAND,
      ALMALINUX_NVIDIA_USERSPACE_COMMAND,
    ];
  }
  if (isRocky9(release) && architecture === "x64") {
    return [NVIDIA_DNF_USERSPACE_COMMAND];
  }
  return [];
}

export function cudaToolkitInstallCommands(
  release: OsRelease,
  architecture: NodeJS.Architecture = process.arch,
): string[] {
  const repoCommands = nvidiaCudaRepoCommands(release, architecture);
  return repoCommands.length > 0
    ? [...repoCommands, "sudo dnf install -y cuda-toolkit"]
    : [];
}

export function nvidiaDriverProbeOutcome(
  status: NvidiaTelemetryStatus,
  pci: DisplayPciInventory,
): PrerequisiteProbeOutcome {
  if (status.state === "ready") {
    return {
      status: "ok",
      detail: status.detail,
      version: status.driverVersion,
      remediationAvailable: false,
    };
  }
  if (pci.state !== "present") {
    return {
      status: "unknown",
      detail: `${pci.detail}. ${status.detail ?? "NVML is unavailable"}`,
      version: status.driverVersion,
      remediationAvailable: false,
    };
  }
  if (displayPciInventoryUsesVfio(pci)) {
    return {
      status: "unknown",
      detail: `${pci.detail}. At least one NVIDIA GPU is bound to vfio-pci and may be intentionally reserved for passthrough; automatic driver installation is disabled.`,
      version: status.driverVersion,
      remediationAvailable: false,
    };
  }

  const installable =
    status.state === "no-library" || status.state === "driver-not-loaded";
  return {
    status: installable ? "missing" : "unknown",
    detail: `${pci.detail}. ${status.detail ?? "NVML did not expose the detected GPU"}`,
    version: status.driverVersion,
    remediationAvailable: installable,
  };
}

function nvidiaDriverIsApplicable(context: PrerequisiteProbeContext): boolean {
  return (
    context.nvidiaPci.state === "present" ||
    context.nvidiaTelemetryStatus().state === "ready"
  );
}

function nvidiaCudaIsApplicable(context: PrerequisiteProbeContext): boolean {
  return context.usage.cudaBuild || nvidiaDriverIsApplicable(context);
}

function nvidiaSmiIsApplicable(context: PrerequisiteProbeContext): boolean {
  return context.nvidiaTelemetryStatus().state === "ready";
}

function rocmKfdIsApplicable(context: PrerequisiteProbeContext): boolean {
  return context.amdPci.state === "present" || context.rocmDeviceAvailable;
}

const UV_PIPX_INSTALL_COMMAND = "pipx install uv";
const UV_STANDALONE_INSTALL_COMMAND =
  "curl -LsSf https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh";

export function uvInstallCommands(
  release: OsRelease,
  pipxAvailable: boolean,
  packageIndexUrl: string | null = null,
): string[] {
  const pipxEnvironment: string[] = [];
  if (packageIndexUrl) {
    pipxEnvironment.push(`PIP_INDEX_URL=${shellQuote(packageIndexUrl)}`);
    const index = new URL(packageIndexUrl);
    if (index.protocol === "http:") {
      pipxEnvironment.push(`PIP_TRUSTED_HOST=${shellQuote(index.host)}`);
    }
  }
  const pipxInstallCommand = [...pipxEnvironment, UV_PIPX_INSTALL_COMMAND].join(
    " ",
  );
  const packageManager = packageManagerForOsRelease(release);
  if (pipxAvailable) {
    return [pipxInstallCommand];
  }
  const prefix = installCommandPrefix(packageManager);
  if (prefix) {
    if (packageManager === "pacman") {
      return [`${prefix} python-pipx`, pipxInstallCommand];
    }
    if (
      packageManager === "apt" ||
      packageManager === "apk" ||
      packageManager === "dnf"
    ) {
      return [`${prefix} pipx`, pipxInstallCommand];
    }
  }
  return [UV_STANDALONE_INSTALL_COMMAND];
}

const uvExecutableProbe = executableProbe(["uv"]);

async function uvPrerequisiteProbe(
  context: PrerequisiteProbeContext,
): Promise<PrerequisiteProbeOutcome> {
  const outcome = await uvExecutableProbe(context);
  if (outcome.status === "missing" || outcome.version !== null) {
    return outcome;
  }
  return {
    status: "missing",
    detail: `${outcome.detail}; could not read uv version`,
    version: null,
  };
}

function probeLibsndfile(): PrerequisiteProbeOutcome {
  try {
    const library = koffi.load("libsndfile.so");
    library.unload();
    return { status: "ok", detail: "libsndfile.so", version: null };
  } catch {
    return { status: "missing", detail: "libsndfile.so", version: null };
  }
}

export const prerequisiteDefinitions: PrerequisiteDefinition[] = [
  {
    id: "cmake",
    group: "build",
    title: "CMake",
    kind: "executable",
    severity: "required",
    blocks: ["llama.cpp build"],
    impact:
      "The configure step spawns cmake directly; without it the build fails with spawn cmake ENOENT after the source checkout and UI build have already run.",
    packages: {
      apt: ["cmake"],
      dnf: ["cmake"],
      pacman: ["cmake"],
      zypper: ["cmake"],
      apk: ["cmake"],
    },
    commands: [],
    docPath: null,
    note: null,
    probe: executableProbe(["cmake"]),
  },
  {
    id: "cxx-toolchain",
    group: "build",
    title: "C/C++ compiler",
    kind: "executable",
    severity: "required",
    blocks: ["llama.cpp build"],
    impact:
      "CMake aborts during configure when no working C and C++ compiler is found.",
    packages: {
      apt: ["build-essential"],
      dnf: ["gcc", "gcc-c++", "make"],
      pacman: ["base-devel"],
      zypper: ["gcc", "gcc-c++", "make"],
      apk: ["build-base"],
    },
    commands: [],
    docPath: null,
    note: "Detection looks for c++, g++ or clang++; the package also provides the matching C compiler.",
    probe: executableProbe(["c++", "g++", "clang++"]),
  },
  {
    id: "make",
    group: "build",
    title: "GNU Make",
    kind: "executable",
    severity: "required",
    blocks: ["llama.cpp build"],
    impact:
      "CMake generates Unix Makefiles by default on Linux, so the build step needs make unless another generator is configured explicitly.",
    packages: {
      apt: ["build-essential"],
      dnf: ["make"],
      pacman: ["base-devel"],
      zypper: ["make"],
      apk: ["build-base"],
    },
    commands: [],
    docPath: null,
    note: null,
    probe: executableProbe(["make"]),
  },
  {
    id: "pkg-config",
    group: "build",
    title: "pkg-config",
    kind: "executable",
    severity: "required",
    blocks: ["llama.cpp build"],
    impact:
      "CMake locates libcurl and other system libraries through pkg-config; without it those lookups fail even when the libraries are installed.",
    packages: {
      apt: ["pkg-config"],
      dnf: ["pkgconf-pkg-config"],
      pacman: ["pkgconf"],
      zypper: ["pkg-config"],
      apk: ["pkgconf"],
    },
    commands: [],
    docPath: null,
    note: null,
    probe: executableProbe(["pkg-config"]),
  },
  {
    id: "libcurl-dev",
    group: "build",
    title: "libcurl development files",
    kind: "pkg-config",
    severity: "recommended",
    blocks: ["llama.cpp build"],
    impact:
      "Downloads moved from libcurl to the vendored cpp-httplib, so current refs configure without it; only building a ref from before that migration still fails at configure time when the headers are absent.",
    packages: {
      apt: ["libcurl4-openssl-dev"],
      dnf: ["libcurl-devel"],
      pacman: ["curl"],
      zypper: ["libcurl-devel"],
      apk: ["curl-dev"],
    },
    commands: [],
    docPath: null,
    note: "LLAMA_CURL is a deprecated no-op on current master; keep the headers only to stay able to build older refs.",
    probe: async (context) => {
      const probe = await probePkgConfigModule("libcurl", context.env);
      if (probe.found) {
        return { status: "ok", detail: "libcurl", version: probe.version };
      }
      const header = findHeader("curl/curl.h");
      return header
        ? { status: "ok", detail: header, version: null }
        : { status: "missing", detail: null, version: null };
    },
  },
  {
    id: "openssl-dev",
    group: "build",
    title: "OpenSSL development files",
    kind: "pkg-config",
    severity: (usage) => (usage.httpsFeatures ? "required" : "recommended"),
    blocks: ["HuggingFace model downloads", "llama-server TLS"],
    impact:
      "The vendored cpp-httplib only speaks HTTPS when OpenSSL headers were present at configure time. Absence never fails the build — CMake merely warns and produces a binary without TLS — so -hf, --model-url and --docker-repo fail at instance startup instead, and --ssl-key-file silently serves plaintext.",
    packages: {
      apt: ["libssl-dev"],
      dnf: ["openssl-devel"],
      pacman: ["openssl"],
      zypper: ["libopenssl-devel"],
      apk: ["openssl-dev"],
    },
    commands: [],
    docPath: null,
    note: "Compiled into llama-server, so installing it takes effect only after a rebuild. OpenSSL 3.0 or newer is required.",
    probe: (context) => probeOpensslDevelopmentFiles(context.env),
  },
  {
    id: "git",
    group: "build",
    title: "Git",
    kind: "executable",
    severity: "required",
    blocks: ["llama.cpp build", "source repositories", "configuration Git"],
    impact:
      "Source checkouts, ref switching, pulls and the configuration repository all shell out to git.",
    packages: {
      apt: ["git"],
      dnf: ["git"],
      pacman: ["git"],
      zypper: ["git"],
      apk: ["git"],
    },
    commands: [],
    docPath: "docs/SOURCE_REPOSITORIES.md",
    note: null,
    probe: executableProbe(["git"]),
  },
  {
    id: "node",
    group: "build",
    title: "Node.js",
    kind: "executable",
    severity: "required",
    blocks: ["llama.cpp web UI build"],
    impact:
      "The UI build needs Node.js on the service PATH. A systemd user service may lack the Node.js installation provided by nvm.",
    packages: {
      apt: ["nodejs"],
      dnf: ["nodejs"],
      pacman: ["nodejs"],
      zypper: ["nodejs"],
      apk: ["nodejs"],
    },
    commands: [],
    docPath: null,
    note: "Disable the UI rebuild on the Build page to skip this dependency.",
    probe: executableProbe(["node"]),
  },
  {
    id: "npm",
    group: "build",
    title: "npm",
    kind: "executable",
    severity: "required",
    blocks: ["llama.cpp web UI build"],
    impact:
      "The ui-install step runs npm ci followed by npm run build in the llama.cpp UI package directory.",
    packages: {
      apt: ["npm"],
      dnf: ["npm"],
      pacman: ["npm"],
      zypper: ["npm"],
      apk: ["npm"],
    },
    commands: [],
    docPath: null,
    note: "Disable the UI rebuild on the Build page to skip this dependency.",
    probe: executableProbe(["npm"]),
  },
  {
    id: "ccache",
    group: "build",
    title: "ccache",
    kind: "executable",
    severity: "recommended",
    blocks: [],
    impact:
      "llama.cpp enables ccache when it is present, which turns repeated rebuilds of the same ref from minutes into seconds.",
    packages: {
      apt: ["ccache"],
      dnf: ["ccache"],
      pacman: ["ccache"],
      zypper: ["ccache"],
      apk: ["ccache"],
    },
    commands: [],
    docPath: null,
    note: null,
    probe: executableProbe(["ccache"]),
  },
  {
    id: "ninja",
    group: "build",
    title: "Ninja",
    kind: "executable",
    severity: "recommended",
    blocks: [],
    impact:
      "A generator that parallelises the build better than Make; picked automatically for fresh build trees when installed (an existing Make tree keeps its generator until a clean build, and an explicit -G in extra CMake arguments always wins).",
    packages: {
      apt: ["ninja-build"],
      dnf: ["ninja-build"],
      pacman: ["ninja"],
      zypper: ["ninja"],
      apk: ["samurai"],
    },
    commands: [],
    docPath: null,
    note: null,
    probe: executableProbe(["ninja"]),
  },
  {
    id: "nvcc",
    group: "cuda",
    title: "CUDA compiler (nvcc)",
    kind: "executable",
    severity: (usage) => (usage.cudaBuild ? "required" : "recommended"),
    blocks: ["CUDA build"],
    impact:
      "GGML_CUDA=ON builds need nvcc. The build environment auto-prepends its directory to PATH once nvcc is found on disk, so an out-of-path toolkit still works for builds.",
    packages: {
      apt: ["nvidia-cuda-toolkit"],
      pacman: ["cuda"],
      zypper: ["cuda-toolkit"],
    },
    commands: [],
    installCommands: (release) => cudaToolkitInstallCommands(release),
    applies: nvidiaCudaIsApplicable,
    docPath: null,
    note: "DNF systems need NVIDIA's distribution-specific CUDA repository before the cuda-toolkit package is available. Also detected through CUDACXX, CUDA_HOME, CUDA_PATH, /usr/local/cuda and /opt/cuda.",
    probe: executableProbe(["nvcc"], ["--version"]),
  },
  {
    id: "nvidia-driver",
    group: "cuda",
    title: "NVIDIA driver (NVML)",
    kind: "capability",
    severity: "required",
    blocks: ["NVIDIA GPU use"],
    impact:
      "GPU detection, VRAM pool capacity and per-process GPU memory telemetry use the resident NVML provider; without a usable NVIDIA driver GPU memory pools must be sized by hand.",
    packages: {},
    commands: [],
    installCommands: (release) => nvidiaDriverInstallCommands(release),
    includeInInstallPlan: false,
    requiresRebootAfterInstall: true,
    applies: nvidiaDriverIsApplicable,
    docPath: "docs/RESOURCE_MANAGEMENT.md",
    note: "NVML ships with the NVIDIA driver, not with the CUDA toolkit. Ubuntu and Rocky Linux use hardware-aware helpers; AlmaLinux 9 uses its signed, precompiled open kernel module packages on x86-64 and aarch64. Its package command allows DNF to select the newest kernel-ABI-compatible set when the repository's newest kmod cannot run on the installed kernel. The install also adds nvidia-smi for operator diagnostics. Reboot remains a separate manual action; after the server returns, press Re-check.",
    probe: async (context) =>
      nvidiaDriverProbeOutcome(
        context.nvidiaTelemetryStatus(),
        context.nvidiaPci,
      ),
  },
  {
    id: "nvidia-smi",
    group: "cuda",
    title: "NVIDIA diagnostics (nvidia-smi)",
    kind: "executable",
    severity: "recommended",
    blocks: [],
    impact:
      "nvidia-smi is useful for inspecting driver state, utilization, temperatures and per-process GPU memory from the host shell.",
    packages: {},
    commands: [],
    installCommands: (release) => nvidiaSmiInstallCommands(release),
    includeInInstallPlan: false,
    applies: nvidiaSmiIsApplicable,
    docPath: null,
    note: "Arriero telemetry uses NVML directly and does not depend on this CLI. The installer adds the utility package matching the Ubuntu driver branch, or NVIDIA's compute userspace package on Rocky Linux 9 and AlmaLinux 9.",
    probe: executableProbe(["nvidia-smi"]),
  },
  {
    id: "numactl",
    group: "numa",
    title: "numactl",
    kind: "executable",
    severity: (usage) => (usage.numaInterleave ? "required" : "recommended"),
    blocks: ["NUMA interleave mode"],
    impact:
      "Interleave placement wraps the spawn in numactl --interleave; instances configured for interleave cannot start without it.",
    packages: {
      apt: ["numactl"],
      dnf: ["numactl"],
      pacman: ["numactl"],
      zypper: ["numactl"],
    },
    commands: [],
    applies: (context) => context.numaMultiNode,
    docPath: "docs/NUMA_PINNING.md",
    note: null,
    probe: executableProbe(["numactl"], ["--show"]),
  },
  {
    id: "cpuset-delegation",
    group: "numa",
    title: "cpuset cgroup delegation",
    kind: "capability",
    severity: (usage) => (usage.numaBind ? "required" : "recommended"),
    blocks: ["NUMA bind mode"],
    impact:
      "Bind placement creates a cpuset cgroup under the delegated user@<uid>.service root; without the Delegate=cpuset drop-in that directory is not writable and bind instances cannot start.",
    packages: {},
    commands: ["scripts/setup-numa-cgroup-delegation.sh"],
    applies: (context) => context.numaMultiNode,
    docPath: "docs/NUMA_PINNING.md",
    note: "One-time setup; the manager must then run inside that user session.",
    probe: async () => ({
      status: detectNumaBind() ? "ok" : "missing",
      detail: "/sys/fs/cgroup delegated cpuset controller",
      version: null,
    }),
  },
  {
    id: "uv",
    group: "python-engines",
    title: "uv",
    kind: "executable",
    severity: (usage) => (usage.pythonEngines ? "required" : "recommended"),
    blocks: ["Python environments"],
    impact:
      "uv is the only supported provisioner for Python inference engines; it also pins the interpreter, so there is no system-python fallback.",
    packages: {},
    commands: [],
    installCommands: (release, context) =>
      uvInstallCommands(
        release,
        findExecutableInPath("pipx", context.env.PATH) !== null,
        context.packageIndexUrl,
      ),
    docPath: "docs/ENVIRONMENTS.md",
    note: "The configured Python mirror must cover the installed consumer uv version. On RHEL-family hosts, the pipx package comes from EPEL. User-scoped installers expose uv in ~/.local/bin; Re-check adds that directory to the manager PATH automatically.",
    probe: uvPrerequisiteProbe,
  },
  {
    id: "rocm-kfd",
    group: "python-engines",
    title: "ROCm kernel driver (/dev/kfd)",
    kind: "device",
    severity: "recommended",
    blocks: ["ROCm environments"],
    impact:
      "ROCm environment variants require an accessible /dev/kfd device; without it they are reported as unavailable.",
    packages: {},
    commands: [],
    applies: rocmKfdIsApplicable,
    docPath: "docs/ENVIRONMENTS.md",
    note: "Needs the amdgpu/ROCm kernel driver and membership in the render/video group.",
    probe: devicePresenceProbe("/dev/kfd"),
  },
  {
    id: "libsndfile",
    group: "python-engines",
    title: "libsndfile",
    kind: "capability",
    severity: (usage) => (usage.sglangEngines ? "required" : "recommended"),
    blocks: ["SGLang environment validation"],
    impact:
      "SGLang can finish package installation but fail its import validation when the host cannot load libsndfile.so.",
    packages: {
      apt: ["libsndfile1-dev"],
      dnf: ["libsndfile-devel"],
      pacman: ["libsndfile"],
      zypper: ["libsndfile-devel"],
      apk: ["libsndfile-dev"],
    },
    commands: [],
    docPath: "docs/ENVIRONMENTS.md",
    note: "The probe loads the unversioned soname used by the failing import; development packages provide that soname on distributions that split it from the runtime library.",
    probe: async () => probeLibsndfile(),
  },
];

export function resolveSeverity(
  definition: PrerequisiteDefinition,
  usage: PrerequisiteUsage,
): PrerequisiteSeverity {
  return typeof definition.severity === "function"
    ? definition.severity(usage)
    : definition.severity;
}

export function findPrerequisiteDefinition(id: string) {
  return prerequisiteDefinitions.find((item) => item.id === id) ?? null;
}
