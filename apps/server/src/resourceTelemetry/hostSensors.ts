import type {
  DesktopHostTelemetrySnapshot,
  HostGpuSnapshot,
  HostThermalSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as NativeTelemetryClient from "./NativeTelemetryClient.ts";

const NVIDIA_MAX_OUTPUT_BYTES = 65_536;
// Apple Silicon `ioreg -r -d 1 -w 0 -c IOAccelerator` includes large `IOReportLegend` tables before `PerformanceStatistics`.
const IOREG_MAX_OUTPUT_BYTES = 524_288;
const SYSFS_READ_TIMEOUT = Duration.millis(500);
const SUBPROCESS_PROBE_TIMEOUT = Duration.millis(1_500);
const SUBPROCESS_FORCE_KILL_AFTER = Duration.millis(250);
const ABSENT_BACKOFF_MS = 5 * 60_000;
const TRANSIENT_BACKOFF_MS = 15_000;
const MAX_LABEL_LENGTH = 128;
const MiB = 1024 * 1024;
const APU_CARVE_OUT_MAX_BYTES = 512 * MiB;

export interface LinuxHwmonTempInput {
  readonly label?: string;
  readonly millidegreesC: number;
  readonly path?: string;
}

export interface LinuxHwmonDevice {
  readonly name: string;
  readonly temps: ReadonlyArray<LinuxHwmonTempInput>;
}

export interface LinuxThermalZone {
  readonly type: string;
  readonly millidegreesC: number;
  readonly path?: string;
}

interface CachedLinuxThermalTarget {
  readonly path: string;
  readonly label?: string;
}

const LINUX_DEDICATED_CPU_HWMON = new Set([
  "coretemp",
  "k10temp",
  "zenpower",
  "zenergy",
  "cpu_thermal",
  "soc_thermal",
  "x86_pkg_temp",
  "cputemp",
  "via_cputemp",
  "ibmpowernv",
  "scpi_sensors",
  "arm_scmi",
]);

const LINUX_LABELED_CPU_HWMON = new Set([
  "thinkpad",
  "dell_smm",
  "dell_ddv",
  "asus_ec_sensors",
  "hp_wmi",
]);

// Pre-compiled ioreg extractors (zero per-poll RegExp allocation).
const IOREG_BLOCK_SPLIT = /(?=^[ |]*\+-o\s)/m;
const IOREG_HEADER_NAME = /\+-o\s+([^\s<]+)/;
const IOREG_PERF_STATS = /"PerformanceStatistics"\s*=\s*\{([^}]*)\}/;
const IOREG_IO_CLASS = /"IOClass"\s*=\s*"([^"]+)"/;
const IOREG_MODEL = /"model"\s*=\s*"([^"]+)"/;
const IOREG_DEVICE_UTIL = /"Device Utilization %"\s*=\s*(\d+(?:\.\d+)?)/;
const IOREG_GPU_ACTIVITY = /"GPU Activity\(%\)"\s*=\s*(\d+(?:\.\d+)?)/;
const IOREG_VRAM_TOTAL_MB = /"VRAM,totalMB"\s*=\s*(\d+(?:\.\d+)?)/;
const IOREG_VRAM_USED_BYTES = /"vramUsedBytes"\s*=\s*(\d+(?:\.\d+)?)/;
const IOREG_IN_USE_SYS_MEM = /"In use system memory"\s*=\s*(\d+(?:\.\d+)?)/;
const IOREG_ALLOC_SYS_MEM = /"Alloc system memory"\s*=\s*(\d+(?:\.\d+)?)/;

function sanitizeLabel(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().slice(0, MAX_LABEL_LENGTH).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeTempC(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0 || value >= 150) return null;
  const rounded = Math.round(value * 10) / 10;
  return rounded > 0 && rounded < 150 ? rounded : null;
}

function sanitizeFraction(percent: number): number | null {
  if (!Number.isFinite(percent) || percent < 0) return null;
  return Math.round(Math.min(1, percent / 100) * 10_000) / 10_000;
}

function sanitizeBytes(bytes: number): number | null {
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  const rounded = Math.round(bytes);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

function parseNumericToken(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("[")) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

function classifyLinuxHwmonDriver(rawName: string): "dedicated" | "labeled" | null {
  const name = rawName.trim().toLowerCase();
  if (LINUX_DEDICATED_CPU_HWMON.has(name)) return "dedicated";
  if (LINUX_LABELED_CPU_HWMON.has(name)) return "labeled";
  return null;
}

function hwmonLabelRank(label: string | undefined, mode: "dedicated" | "labeled"): number | null {
  const lower = (label ?? "").trim().toLowerCase();
  if (
    lower &&
    /\b(?:gpu|ambient|bat|battery|dimm|ddr|vrm|pch|nvme|wifi|wlan|skin|fan|chassis)\b/.test(lower)
  ) {
    return null;
  }
  // Prefer real die/package sensors over `Tctl`, which adds a +10–27°C fan offset on some AMD CPUs.
  if (/^(?:package id \d+|package|tdie|cpu die|soc|cpu(?: temp)?)$/.test(lower)) return 4;
  if (lower === "tctl") return 3;
  if (/\b(?:package|tdie|tctl|cpu|soc)\b/.test(lower)) return 2;
  if (/\b(?:tccd\d*|core\s*\d*)\b/.test(lower)) return 1;
  return mode === "dedicated" ? 0 : null;
}

/**
 * Picks the best CPU/package temperature from Linux `/sys/class/hwmon` candidates, returning all
 * paths tied at the top priority+rank so dual-socket hosts track the hottest package across polls.
 */
export function pickLinuxHwmonThermal(devices: ReadonlyArray<LinuxHwmonDevice>) {
  let bestKey = -1;
  let bestTempC = -1;
  let bestLabel: string | undefined = undefined;
  let targets: Array<CachedLinuxThermalTarget> = [];

  for (const device of devices) {
    const mode = classifyLinuxHwmonDriver(device.name);
    if (mode === null) continue;
    const driverPriority = mode === "dedicated" ? 2 : 1;
    for (const input of device.temps) {
      const rank = hwmonLabelRank(input.label, mode);
      if (rank === null) continue;
      const tempC = sanitizeTempC(input.millidegreesC / 1000);
      if (tempC === null) continue;
      const label = sanitizeLabel(input.label) ?? sanitizeLabel(device.name);
      const key = driverPriority * 10 + rank;
      if (key > bestKey) {
        bestKey = key;
        bestTempC = tempC;
        bestLabel = label;
        targets = input.path ? [{ path: input.path, ...(label ? { label } : {}) }] : [];
      } else if (key === bestKey) {
        if (input.path) targets.push({ path: input.path, ...(label ? { label } : {}) });
        if (tempC > bestTempC) {
          bestTempC = tempC;
          bestLabel = label;
        }
      }
    }
  }

  return bestKey === -1
    ? null
    : {
        reading: {
          temperatureCelsius: bestTempC,
          ...(bestLabel ? { label: bestLabel } : {}),
        } satisfies HostThermalSnapshot,
        targets,
      };
}

function thermalZoneRank(rawType: string): number | null {
  const type = rawType.trim().toLowerCase();
  if (!type) return null;
  if (
    /(?:gpu|bat|battery|wifi|wlan|iwlwifi|skin|chassis|ambient|nvme|ddr|dimm|pmic|charger|usb|display|modem)/.test(
      type,
    )
  ) {
    return null;
  }
  if (
    type === "x86_pkg_temp" ||
    type === "cpu-die-thermal" ||
    type === "cpu_thermal" ||
    type === "cpu-thermal" ||
    type === "cpu0-thermal" ||
    type === "soc_thermal" ||
    type === "soc-thermal" ||
    type.startsWith("cpu-pkg")
  ) {
    return 3;
  }
  if (type.includes("cpu") || type.startsWith("bigcore") || type === "tcpu") return 2;
  if (type === "acpitz" || type === "b0d4") return 1;
  return null;
}

/** Fallback CPU/SoC temperature selector from Linux `/sys/class/thermal/thermal_zone*`. */
export function pickLinuxThermalZone(zones: ReadonlyArray<LinuxThermalZone>) {
  let bestRank = -1;
  let bestTempC = -1;
  let bestLabel: string | undefined = undefined;
  let targets: Array<CachedLinuxThermalTarget> = [];

  for (const zone of zones) {
    const rank = thermalZoneRank(zone.type);
    if (rank === null) continue;
    const tempC = sanitizeTempC(zone.millidegreesC / 1000);
    if (tempC === null) continue;
    const label = sanitizeLabel(zone.type);
    if (rank > bestRank) {
      bestRank = rank;
      bestTempC = tempC;
      bestLabel = label;
      targets = zone.path ? [{ path: zone.path, ...(label ? { label } : {}) }] : [];
    } else if (rank === bestRank) {
      if (zone.path) targets.push({ path: zone.path, ...(label ? { label } : {}) });
      if (tempC > bestTempC) {
        bestTempC = tempC;
        bestLabel = label;
      }
    }
  }

  return bestRank === -1
    ? null
    : {
        reading: {
          temperatureCelsius: bestTempC,
          ...(bestLabel ? { label: bestLabel } : {}),
        } satisfies HostThermalSnapshot,
        targets,
      };
}

/** Parses `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits`. */
export function parseNvidiaSmiCsv(output: string): ReadonlyArray<HostGpuSnapshot> {
  const gpus: Array<HostGpuSnapshot> = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(",").map((part) => part.trim());
    if (parts.length < 5) continue;
    const metricStart = parts.length - 4;
    const name = sanitizeLabel(parts.slice(0, metricStart).join(", "));
    if (!name) continue;
    const utilRaw = parseNumericToken(parts[metricStart]);
    const memUsedMiB = parseNumericToken(parts[metricStart + 1]);
    const memTotalMiB = parseNumericToken(parts[metricStart + 2]);
    const tempRaw = parseNumericToken(parts[metricStart + 3]);

    const utilization = utilRaw === null ? null : sanitizeFraction(utilRaw);
    const totalBytes =
      memTotalMiB !== null && memTotalMiB > 0 ? sanitizeBytes(memTotalMiB * MiB) : null;
    const usedBytes =
      totalBytes !== null && memUsedMiB !== null
        ? sanitizeBytes(Math.min(totalBytes, Math.max(0, memUsedMiB * MiB)))
        : null;
    const tempC = tempRaw === null ? null : sanitizeTempC(tempRaw);

    if (utilization === null && usedBytes === null) continue;
    gpus.push({
      name,
      utilization,
      memoryUsedBytes: usedBytes,
      memoryTotalBytes: usedBytes !== null ? totalBytes : null,
      ...(tempC !== null ? { temperatureCelsius: tempC } : {}),
    });
  }
  return gpus;
}

function matchNumber(text: string, pattern: RegExp): number | null {
  const raw = pattern.exec(text)?.[1];
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/**
 * Parses `/usr/sbin/ioreg -r -d 1 -w 0 -c IOAccelerator` output per top-level accelerator block so
 * multiple GPUs never cross-associate utilization and memory fields.
 */
export function parseDarwinIoAccelerator(output: string): ReadonlyArray<HostGpuSnapshot> {
  const blocks = output.split(IOREG_BLOCK_SPLIT).filter((block) => block.includes("+-o "));
  const gpus: Array<HostGpuSnapshot> = [];

  for (const block of blocks) {
    const perf = IOREG_PERF_STATS.exec(block)?.[1] ?? "";
    const headerName = IOREG_HEADER_NAME.exec(block)?.[1];
    const ioClass = IOREG_IO_CLASS.exec(block)?.[1]?.trim();
    const model = IOREG_MODEL.exec(block)?.[1]?.trim();
    const name = sanitizeLabel(model || ioClass || headerName || "GPU");
    if (!name) continue;

    const utilPercent =
      matchNumber(perf, IOREG_DEVICE_UTIL) ?? matchNumber(perf, IOREG_GPU_ACTIVITY);
    const utilization = utilPercent === null ? null : sanitizeFraction(utilPercent);

    const vramTotalMb = matchNumber(block, IOREG_VRAM_TOTAL_MB);
    const vramUsedBytes = matchNumber(perf, IOREG_VRAM_USED_BYTES);
    if (vramTotalMb !== null && vramTotalMb > 0 && vramUsedBytes !== null) {
      const total = sanitizeBytes(vramTotalMb * MiB);
      const used =
        total === null ? null : sanitizeBytes(Math.min(total, Math.max(0, vramUsedBytes)));
      if (utilization === null && used === null) continue;
      gpus.push({
        name,
        utilization,
        memoryUsedBytes: used,
        memoryTotalBytes: used !== null ? total : null,
      });
      continue;
    }

    if (utilization === null) continue;
    const inUseSystemMemory =
      matchNumber(perf, IOREG_IN_USE_SYS_MEM) ?? matchNumber(perf, IOREG_ALLOC_SYS_MEM);
    const isUnified =
      (ioClass?.startsWith("AGXAccelerator") ?? false) ||
      (headerName?.startsWith("AGXAccelerator") ?? false) ||
      inUseSystemMemory !== null;
    gpus.push({
      name,
      utilization,
      memoryUsedBytes:
        isUnified && inUseSystemMemory !== null ? sanitizeBytes(inUseSystemMemory) : null,
      memoryTotalBytes: null,
      ...(isUnified ? { unifiedMemory: true } : {}),
    });
  }

  return gpus;
}

/** Extracts fresh thermal state and CPU speed limit from Electron desktop telemetry; ignores stale samples. */
export function extractDesktopThermal(
  snapshot: DesktopHostTelemetrySnapshot | null | undefined,
): HostThermalSnapshot | null {
  if (!snapshot || snapshot.power.stale || snapshot.power.thermalState === "unknown") return null;
  const rawSpeedLimit = Option.getOrUndefined(snapshot.speedLimitPercent);
  const speedLimitPercent =
    rawSpeedLimit !== undefined &&
    Number.isFinite(rawSpeedLimit) &&
    rawSpeedLimit >= 0 &&
    rawSpeedLimit <= 100
      ? Math.round(rawSpeedLimit)
      : undefined;
  return {
    temperatureCelsius: null,
    thermalState: snapshot.power.thermalState,
    ...(speedLimitPercent !== undefined ? { speedLimitPercent } : {}),
  };
}

interface AmdCardDetails {
  readonly name: string;
  readonly vramTotalBytes: number | null;
  readonly unifiedMemory: boolean;
  readonly tempPath: string | null;
}

type CachedLinuxDrmCard =
  | { readonly kind: "nvidia"; readonly deviceDir: string }
  | { readonly kind: "amd"; readonly deviceDir: string; details: AmdCardDetails | null };

const tempIndex = (file: string) => Number(file.slice(4, -6));

const discoverLinuxThermal = Effect.fn("HostResources.discoverLinuxThermal")(function* (
  fs: FileSystem.FileSystem,
) {
  const readText = (path: string) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
  const readDir = (path: string) =>
    fs.readDirectory(path).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));

  const hwmonDevices: Array<LinuxHwmonDevice> = [];
  const hwmonEntries = [...(yield* readDir("/sys/class/hwmon"))]
    .filter((entry) => entry.startsWith("hwmon"))
    .sort();
  for (const entry of hwmonEntries) {
    const dir = `/sys/class/hwmon/${entry}`;
    const name = (yield* readText(`${dir}/name`)).trim();
    if (classifyLinuxHwmonDriver(name) === null) continue;
    const files = yield* readDir(dir);
    // Sort numerically so temp1_input (`Package id 0`) is always checked on >15-core CPUs.
    const tempInputs = files
      .filter((file) => /^temp\d+_input$/.test(file))
      .sort((left, right) => tempIndex(left) - tempIndex(right));
    const temps: Array<LinuxHwmonTempInput> = [];
    for (const file of tempInputs) {
      const path = `${dir}/${file}`;
      const raw = parseNumericToken(yield* readText(path));
      if (raw === null) continue;
      const labelFile = file.replace(/_input$/, "_label");
      const label = files.includes(labelFile)
        ? (yield* readText(`${dir}/${labelFile}`)).trim()
        : undefined;
      temps.push({ millidegreesC: raw, path, ...(label ? { label } : {}) });
    }
    if (temps.length > 0) hwmonDevices.push({ name, temps });
  }
  const hwmonBest = pickLinuxHwmonThermal(hwmonDevices);
  if (hwmonBest && hwmonBest.targets.length > 0) return hwmonBest;

  const zones: Array<LinuxThermalZone> = [];
  const zoneEntries = [...(yield* readDir("/sys/class/thermal"))]
    .filter((entry) => entry.startsWith("thermal_zone"))
    .sort();
  for (const entry of zoneEntries) {
    const dir = `/sys/class/thermal/${entry}`;
    const type = (yield* readText(`${dir}/type`)).trim();
    if (thermalZoneRank(type) === null) continue;
    const path = `${dir}/temp`;
    const raw = parseNumericToken(yield* readText(path));
    if (raw === null) continue;
    zones.push({ type, millidegreesC: raw, path });
  }
  const zoneBest = pickLinuxThermalZone(zones);
  return zoneBest && zoneBest.targets.length > 0 ? zoneBest : null;
});

const discoverAmdCardDetails = Effect.fn("HostResources.discoverAmdCardDetails")(function* (
  fs: FileSystem.FileSystem,
  deviceDir: string,
): Effect.fn.Return<AmdCardDetails> {
  const readText = (path: string) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
  const readDir = (path: string) =>
    fs.readDirectory(path).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));

  const vramTotalRaw = parseNumericToken(yield* readText(`${deviceDir}/mem_info_vram_total`));
  const total = vramTotalRaw !== null && vramTotalRaw > 0 ? sanitizeBytes(vramTotalRaw) : null;
  // AMD APUs expose a small <= 512 MiB BIOS carve-out as vram_total; treat as unified memory.
  const unifiedMemory = total !== null && total <= APU_CARVE_OUT_MAX_BYTES;
  const hwmonDirs = [...(yield* readDir(`${deviceDir}/hwmon`))]
    .filter((d) => d.startsWith("hwmon"))
    .sort();
  let tempPath: string | null = null;
  let bestTempRank = -1;
  for (const hwmonDir of hwmonDirs) {
    const dir = `${deviceDir}/hwmon/${hwmonDir}`;
    const files = yield* readDir(dir);
    const inputs = files
      .filter((file) => /^temp\d+_input$/.test(file))
      .sort((left, right) => tempIndex(left) - tempIndex(right));
    for (const file of inputs) {
      const candidatePath = `${dir}/${file}`;
      const raw = parseNumericToken(yield* readText(candidatePath));
      if (raw === null || sanitizeTempC(raw / 1000) === null) continue;
      const labelFile = file.replace(/_input$/, "_label");
      const label = files.includes(labelFile)
        ? (yield* readText(`${dir}/${labelFile}`)).trim().toLowerCase()
        : "";
      const rank = label === "edge" ? 3 : label === "junction" ? 2 : label === "mem" ? 0 : 1;
      if (rank > bestTempRank) {
        bestTempRank = rank;
        tempPath = candidatePath;
      }
    }
  }
  const productName = sanitizeLabel(yield* readText(`${deviceDir}/product_name`));
  return {
    name: productName ?? "AMD GPU",
    vramTotalBytes: unifiedMemory ? null : total,
    unifiedMemory,
    tempPath,
  };
});

const discoverLinuxDrmCards = Effect.fn("HostResources.discoverLinuxDrmCards")(function* (
  fs: FileSystem.FileSystem,
) {
  const readText = (path: string) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
  const readDir = (path: string) =>
    fs.readDirectory(path).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));

  const cardEntries = [...(yield* readDir("/sys/class/drm"))]
    .filter((entry) => /^card\d+$/.test(entry))
    .sort();
  const cards: Array<CachedLinuxDrmCard> = [];

  for (const card of cardEntries) {
    const deviceDir = `/sys/class/drm/${card}/device`;
    const vendor = (yield* readText(`${deviceDir}/vendor`)).trim().toLowerCase();
    if (vendor === "0x10de") {
      cards.push({ kind: "nvidia", deviceDir });
    } else if (vendor === "0x1002") {
      // Defer VRAM/hwmon discovery until the card's first active poll so suspended GPUs stay asleep.
      cards.push({ kind: "amd", deviceDir, details: null });
    }
  }
  return cards;
});

const resolveNvidiaSmiPath = Effect.fn("HostResources.resolveNvidiaSmiPath")(function* (
  fs: FileSystem.FileSystem,
  platform: NodeJS.Platform,
  hostEnv: NodeJS.ProcessEnv,
) {
  // Only probe trusted absolute paths so PATH or cwd files can never be executed.
  const candidates =
    platform === "win32"
      ? [
          `${hostEnv.SystemRoot ?? hostEnv.WINDIR ?? "C:\\Windows"}\\System32\\nvidia-smi.exe`,
          `${hostEnv.ProgramFiles ?? "C:\\Program Files"}\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe`,
        ]
      : [
          "/usr/bin/nvidia-smi",
          "/usr/local/bin/nvidia-smi",
          "/usr/lib/wsl/lib/nvidia-smi",
          "/run/current-system/sw/bin/nvidia-smi",
          "/opt/nvidia/bin/nvidia-smi",
        ];
  for (const candidate of candidates) {
    if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
      return candidate;
    }
  }
  return null;
});

type BoundedOutputResult =
  | { readonly kind: "ok"; readonly output: string; readonly truncated: boolean }
  | { readonly kind: "absent" }
  | { readonly kind: "transient" };

const readBoundedStdout = Effect.fn("HostResources.readBoundedStdout")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  inFlight: Ref.Ref<object | null>,
  executable: string,
  args: ReadonlyArray<string>,
  maxBytes: number,
): Effect.fn.Return<BoundedOutputResult> {
  // Never spawn another probe while a previous one is still stuck in uninterruptible cleanup.
  const token = {};
  const acquired = yield* Ref.modify(inFlight, (owner) =>
    owner !== null ? [false, owner] : [true, token],
  );
  if (!acquired) return { kind: "transient" } as const;
  const release = Ref.update(inFlight, (owner) => (owner === token ? null : owner));

  const command = ChildProcess.make(executable, args, {
    stdin: "ignore",
    stderr: "ignore",
    killSignal: "SIGTERM",
    forceKillAfter: SUBPROCESS_FORCE_KILL_AFTER,
  });

  const outcome = yield* Deferred.make<BoundedOutputResult>();

  const run = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(command);
      const chunks: Array<Uint8Array> = [];
      let totalBytes = 0;
      yield* handle.stdout.pipe(
        // Stop strictly after exceeding `maxBytes` so exact-chunk-boundary streams still flag truncation.
        Stream.takeUntil((chunk) => {
          totalBytes += chunk.byteLength;
          return totalBytes > maxBytes;
        }),
        Stream.run(
          Sink.forEach((chunk: Uint8Array) =>
            Effect.sync(() => {
              chunks.push(chunk);
            }),
          ),
        ),
      );
      const merged = Buffer.concat(chunks);
      const truncated = merged.byteLength > maxBytes;
      if (!truncated) {
        const exitCode = yield* handle.exitCode;
        if (exitCode !== 0) return { kind: "transient" as const };
      }
      const bounded = truncated ? merged.subarray(0, maxBytes) : merged;
      return { kind: "ok" as const, output: bounded.toString("utf8"), truncated };
    }),
  ).pipe(
    Effect.matchEffect({
      onFailure: (error) => {
        const kind =
          error.reason._tag === "NotFound" ? ("absent" as const) : ("transient" as const);
        return release.pipe(Effect.andThen(Deferred.succeed(outcome, { kind })));
      },
      onSuccess: (result) => release.pipe(Effect.andThen(Deferred.succeed(outcome, result))),
    }),
    Effect.ensuring(release),
  );

  // Fork detached and time out only the result wait, so an unkillable D-state child's
  // finalizer can never block `readWithSensors` (and CPU/Memory/Disk gauges) or server exit.
  const probeFiber = yield* Effect.forkDetach(run);
  const interruptProbe = Effect.forkDetach(Fiber.interrupt(probeFiber)).pipe(Effect.asVoid);
  const waited = yield* Deferred.await(outcome).pipe(
    Effect.timeoutOption(SUBPROCESS_PROBE_TIMEOUT),
    Effect.onInterrupt(() => interruptProbe),
  );
  if (waited._tag === "None") {
    yield* interruptProbe;
    return { kind: "transient" } as const;
  }
  return waited.value;
});

const runSingleFlightBounded = Effect.fn("HostResources.runSingleFlightBounded")(function* <A>(
  inFlight: Ref.Ref<object | null>,
  timeout: Duration.Duration,
  work: Effect.Effect<A>,
): Effect.fn.Return<Option.Option<A>> {
  const token = {};
  const acquired = yield* Ref.modify(inFlight, (owner) =>
    owner !== null ? [false, owner] : [true, token],
  );
  if (!acquired) return Option.none<A>();
  const release = Ref.update(inFlight, (owner) => (owner === token ? null : owner));
  const outcome = yield* Deferred.make<A>();
  // Fork detached and do not interrupt on timeout: an uninterruptible libuv fs read cannot
  // be cancelled, so holding `inFlight` until it exits caps any hung driver at one thread.
  yield* Effect.forkDetach(
    work.pipe(
      Effect.tap((value) => release.pipe(Effect.andThen(Deferred.succeed(outcome, value)))),
      Effect.ensuring(release),
    ),
  );
  return yield* Deferred.await(outcome).pipe(Effect.timeoutOption(timeout));
});

const makeSubprocessGpuProbe = Effect.fn("HostResources.makeSubprocessGpuProbe")(
  function* (config: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly resolvePath: () => Effect.Effect<string | null>;
    readonly args: ReadonlyArray<string>;
    readonly maxBytes: number;
    readonly parse: (output: string) => ReadonlyArray<HostGpuSnapshot>;
    readonly isTransientEmpty?: (output: string) => boolean;
  }) {
    const inFlight = yield* Ref.make<object | null>(null);
    let cachedPath: string | null = null;
    let backoffUntilMs = 0;

    return Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (now < backoffUntilMs) return [] as ReadonlyArray<HostGpuSnapshot>;
      if (cachedPath === null) {
        const resolved = yield* runSingleFlightBounded(
          inFlight,
          SYSFS_READ_TIMEOUT,
          config.resolvePath(),
        );
        if (resolved._tag === "None") {
          backoffUntilMs = now + TRANSIENT_BACKOFF_MS;
          return [] as ReadonlyArray<HostGpuSnapshot>;
        }
        cachedPath = resolved.value;
      }
      if (cachedPath === null) {
        backoffUntilMs = now + ABSENT_BACKOFF_MS;
        return [] as ReadonlyArray<HostGpuSnapshot>;
      }
      const result = yield* readBoundedStdout(
        config.spawner,
        inFlight,
        cachedPath,
        config.args,
        config.maxBytes,
      );
      if (result.kind === "transient") {
        backoffUntilMs = now + TRANSIENT_BACKOFF_MS;
        return [] as ReadonlyArray<HostGpuSnapshot>;
      }
      if (result.kind === "absent") {
        cachedPath = null;
        backoffUntilMs = now + ABSENT_BACKOFF_MS;
        return [] as ReadonlyArray<HostGpuSnapshot>;
      }
      const gpus = config.parse(result.output);
      if (gpus.length === 0) {
        const transient = result.truncated || (config.isTransientEmpty?.(result.output) ?? false);
        backoffUntilMs = now + (transient ? TRANSIENT_BACKOFF_MS : ABSENT_BACKOFF_MS);
      }
      return gpus;
    });
  },
);

export interface HostSensorSample {
  readonly thermal?: HostThermalSnapshot;
  readonly gpus?: ReadonlyArray<HostGpuSnapshot>;
}

/**
 * Creates a service-scoped sensor sampler with cached topology/paths and bounded probes.
 * Never called on base `HostResources.read` so automatic load-balancing pays zero cost.
 */
export const makeHostSensorSampler = Effect.fn("HostResources.makeHostSensorSampler")(
  function* (deps: {
    readonly fs: FileSystem.FileSystem;
    readonly platform: NodeJS.Platform;
    readonly hostEnv: NodeJS.ProcessEnv;
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly nativeTelemetry: NativeTelemetryClient.NativeTelemetryClient["Service"];
    readonly readDesktopSnapshot: Effect.Effect<Option.Option<DesktopHostTelemetrySnapshot>>;
  }) {
    const readText = (path: string) =>
      deps.fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));

    const linuxThermalInFlight = yield* Ref.make<object | null>(null);
    const linuxDrmInFlight = yield* Ref.make<object | null>(null);
    let linuxThermalTargets: ReadonlyArray<CachedLinuxThermalTarget> | null = null;
    let linuxThermalBackoffUntilMs = 0;
    let linuxDrmCache: {
      readonly cards: ReadonlyArray<CachedLinuxDrmCard>;
      readonly expiresAtMs: number;
    } | null = null;
    let linuxDrmBackoffUntilMs = 0;

    const probeNvidiaSmi = yield* makeSubprocessGpuProbe({
      spawner: deps.spawner,
      resolvePath: () => resolveNvidiaSmiPath(deps.fs, deps.platform, deps.hostEnv),
      args: [
        "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu",
        "--format=csv,noheader,nounits",
      ],
      maxBytes: NVIDIA_MAX_OUTPUT_BYTES,
      parse: parseNvidiaSmiCsv,
    });

    const probeDarwinGpus = yield* makeSubprocessGpuProbe({
      spawner: deps.spawner,
      resolvePath: () => Effect.succeed("/usr/sbin/ioreg"),
      args: ["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"],
      maxBytes: IOREG_MAX_OUTPUT_BYTES,
      parse: parseDarwinIoAccelerator,
      isTransientEmpty: (output) => output.includes("+-o "),
    });

    const readLinuxThermal = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (now < linuxThermalBackoffUntilMs) return null;

      const work = Effect.gen(function* () {
        if (linuxThermalTargets !== null) {
          let hottest: HostThermalSnapshot | null = null;
          for (const target of linuxThermalTargets) {
            const raw = parseNumericToken(yield* readText(target.path));
            const tempC = raw === null ? null : sanitizeTempC(raw / 1000);
            if (tempC !== null && (hottest === null || tempC > hottest.temperatureCelsius!)) {
              hottest = {
                temperatureCelsius: tempC,
                ...(target.label ? { label: target.label } : {}),
              };
            }
          }
          if (hottest !== null) return hottest;
          // Cached sensor(s) disappeared or went invalid (e.g. suspend/resume); rediscover.
          linuxThermalTargets = null;
        }
        const discovered = yield* discoverLinuxThermal(deps.fs);
        if (discovered === null) {
          linuxThermalBackoffUntilMs = now + ABSENT_BACKOFF_MS;
          return null;
        }
        linuxThermalTargets = discovered.targets;
        return discovered.reading;
      });

      const timed = yield* runSingleFlightBounded(linuxThermalInFlight, SYSFS_READ_TIMEOUT, work);
      if (timed._tag === "None") {
        linuxThermalBackoffUntilMs = now + TRANSIENT_BACKOFF_MS;
        return null;
      }
      return timed.value;
    });

    const readLinuxDrm = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (now < linuxDrmBackoffUntilMs) {
        return { gpus: [] as ReadonlyArray<HostGpuSnapshot>, skipNvidia: true };
      }

      const work = Effect.gen(function* () {
        if (linuxDrmCache === null || now >= linuxDrmCache.expiresAtMs) {
          const cards = yield* discoverLinuxDrmCards(deps.fs);
          linuxDrmCache = { cards, expiresAtMs: now + ABSENT_BACKOFF_MS };
        }
        const gpus: Array<HostGpuSnapshot> = [];
        let nvidiaDrmCardCount = 0;
        let nvidiaSuspendedCount = 0;

        for (const card of linuxDrmCache.cards) {
          const runtimeStatus = (yield* readText(`${card.deviceDir}/power/runtime_status`)).trim();
          const suspended = runtimeStatus === "suspended";
          if (card.kind === "nvidia") {
            nvidiaDrmCardCount++;
            if (suspended) nvidiaSuspendedCount++;
            continue;
          }
          if (suspended) continue;
          const details =
            card.details ?? (card.details = yield* discoverAmdCardDetails(deps.fs, card.deviceDir));

          const busyRaw = parseNumericToken(yield* readText(`${card.deviceDir}/gpu_busy_percent`));
          const utilization = busyRaw === null ? null : sanitizeFraction(busyRaw);
          let used: number | null = null;
          if (!details.unifiedMemory && details.vramTotalBytes !== null) {
            const vramUsedRaw = parseNumericToken(
              yield* readText(`${card.deviceDir}/mem_info_vram_used`),
            );
            if (vramUsedRaw !== null) {
              used = sanitizeBytes(Math.min(details.vramTotalBytes, Math.max(0, vramUsedRaw)));
            }
          }
          if (utilization === null && used === null) continue;

          let temperatureCelsius: number | null = null;
          if (details.tempPath !== null) {
            const tempRaw = parseNumericToken(yield* readText(details.tempPath));
            if (tempRaw !== null) temperatureCelsius = sanitizeTempC(tempRaw / 1000);
          }
          gpus.push({
            name: details.name,
            utilization,
            memoryUsedBytes: used,
            memoryTotalBytes: used !== null ? details.vramTotalBytes : null,
            ...(temperatureCelsius !== null ? { temperatureCelsius } : {}),
            ...(details.unifiedMemory ? { unifiedMemory: true } : {}),
          });
        }

        // Skip nvidia-smi when NVIDIA DRM cards exist and every one is runtime-suspended (hybrid laptop battery).
        const skipNvidia = nvidiaDrmCardCount > 0 && nvidiaSuspendedCount === nvidiaDrmCardCount;
        return { gpus, skipNvidia };
      });

      const timed = yield* runSingleFlightBounded(linuxDrmInFlight, SYSFS_READ_TIMEOUT, work);
      if (timed._tag === "None") {
        linuxDrmBackoffUntilMs = now + TRANSIENT_BACKOFF_MS;
        return { gpus: [] as ReadonlyArray<HostGpuSnapshot>, skipNvidia: true };
      }
      return timed.value;
    });

    const readNativeSensors = deps.nativeTelemetry.hostSensors.pipe(
      Effect.orElseSucceed(() => ({
        thermal: null,
        gpus: [] as ReadonlyArray<HostGpuSnapshot>,
      })),
    );

    const sample = Effect.fn("HostResources.sampleSensors")(
      function* (): Effect.fn.Return<HostSensorSample> {
        if (deps.platform === "linux") {
          const [thermal, drm] = yield* Effect.all([readLinuxThermal, readLinuxDrm], {
            concurrency: "unbounded",
          });
          const nvidiaGpus = drm.skipNvidia ? [] : yield* probeNvidiaSmi;
          const gpus = [...nvidiaGpus, ...drm.gpus];
          return {
            ...(thermal ? { thermal } : {}),
            ...(gpus.length > 0 ? { gpus } : {}),
          };
        }

        if (deps.platform === "darwin") {
          const desktopThermal = extractDesktopThermal(
            Option.getOrUndefined(yield* deps.readDesktopSnapshot),
          );
          const [fallbackThermal, gpus] = yield* Effect.all(
            [
              desktopThermal !== null
                ? Effect.succeed(desktopThermal)
                : readNativeSensors.pipe(Effect.map((reading) => reading.thermal)),
              probeDarwinGpus,
            ],
            { concurrency: "unbounded" },
          );
          return {
            ...(fallbackThermal ? { thermal: fallbackThermal } : {}),
            ...(gpus.length > 0 ? { gpus } : {}),
          };
        }

        if (deps.platform === "win32") {
          const [nativeReading, nvidiaGpus] = yield* Effect.all(
            [readNativeSensors, probeNvidiaSmi],
            { concurrency: "unbounded" },
          );
          const gpus =
            nvidiaGpus.length > 0
              ? [...nvidiaGpus, ...nativeReading.gpus.filter((gpu) => !/nvidia/i.test(gpu.name))]
              : nativeReading.gpus;
          return {
            ...(nativeReading.thermal ? { thermal: nativeReading.thermal } : {}),
            ...(gpus.length > 0 ? { gpus } : {}),
          };
        }

        return {};
      },
    );

    const sensorsCache = yield* Cache.make({
      capacity: 1,
      lookup: (_key: "sensors") => sample(),
      timeToLive: "5 seconds",
    });

    return {
      read: Cache.get(sensorsCache, "sensors"),
    };
  },
);
