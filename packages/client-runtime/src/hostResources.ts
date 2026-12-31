import type { HostPowerThermalState } from "@t3tools/contracts/background";
import type { HostGpuSnapshot, HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { percentOf, percentUsed } from "./hostStorage.ts";

export type HostResourceTone = "error" | "warning" | null;

export type KnownThermalState = Exclude<HostPowerThermalState, "unknown">;

export interface HostThermalSummary {
  readonly temperatureCelsius: number | null;
  /** 0–100 bar fill mapped across 20–100°C; null when only OS thermal state is available. */
  readonly barFill: number | null;
  readonly label: string | null;
  readonly thermalState: KnownThermalState | null;
  readonly speedLimitPercent: number | null;
  readonly throttled: boolean;
  readonly tone: HostResourceTone;
}

export interface HostGpuEntry {
  readonly key: string;
  readonly name: string;
  readonly utilizationPercent: number | null;
  readonly memoryUsedBytes: number | null;
  readonly memoryTotalBytes: number | null;
  readonly memoryUsedPercent: number | null;
  readonly temperatureCelsius: number | null;
  readonly temperatureTone: HostResourceTone;
  readonly unifiedMemory: boolean;
}

export interface HostVramSummary {
  readonly usedBytes: number;
  readonly totalBytes: number;
  readonly usedPercent: number;
  readonly gpus: ReadonlyArray<HostGpuEntry>;
}

export interface HostGpuSummary {
  /** Readable GPUs in stable server-reported order. */
  readonly gpus: ReadonlyArray<HostGpuEntry>;
  /** Busiest GPU with a valid utilization reading (discrete wins ties); null when none report utilization. */
  readonly primaryUtilization: HostGpuEntry | null;
  readonly gpuTone: HostResourceTone;
  /** Discrete (non-unified) VRAM summary; null when no discrete GPU reports used+total VRAM. */
  readonly vram: HostVramSummary | null;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

function gpuTemperatureTone(tempC: number | null): HostResourceTone {
  if (tempC === null) return null;
  if (tempC >= 95) return "error";
  if (tempC >= 90) return "warning";
  return null;
}

function worstTone(left: HostResourceTone, right: HostResourceTone): HostResourceTone {
  if (left === "error" || right === "error") return "error";
  if (left === "warning" || right === "warning") return "warning";
  return null;
}

/** Summarizes host CPU/SoC thermal data for Machine Load, or returns null when nothing is readable. */
export function summarizeHostThermal(
  snapshot: Pick<HostResourcesSnapshot, "thermal">,
): HostThermalSummary | null {
  const thermal = snapshot.thermal;
  if (!thermal) return null;

  const temperatureCelsius =
    thermal.temperatureCelsius !== null ? Math.round(thermal.temperatureCelsius * 10) / 10 : null;
  const thermalState: KnownThermalState | null =
    thermal.thermalState && thermal.thermalState !== "unknown" ? thermal.thermalState : null;

  if (temperatureCelsius === null && thermalState === null) return null;

  const speedLimitPercent =
    thermal.speedLimitPercent !== undefined ? Math.round(thermal.speedLimitPercent) : null;
  const throttled =
    thermal.throttled === true || (speedLimitPercent !== null && speedLimitPercent < 100);

  // High-Tjmax laptops and Apple Silicon SoCs run 95–110°C under normal builds without stalling;
  // color only from OS thermal state or active throttling so alerts mean work is actually slowed.
  const tone: HostResourceTone =
    thermalState === "critical"
      ? "error"
      : thermalState === "serious" || throttled
        ? "warning"
        : null;

  return {
    temperatureCelsius,
    barFill:
      temperatureCelsius === null
        ? null
        : Math.round(clamp01((temperatureCelsius - 20) / 80) * 100),
    label: thermal.label ?? null,
    thermalState,
    speedLimitPercent,
    throttled,
    tone,
  };
}

function normalizeGpuEntry(gpu: HostGpuSnapshot): Omit<HostGpuEntry, "key"> | null {
  const unifiedMemory = gpu.unifiedMemory === true;
  const utilizationPercent = gpu.utilization !== null ? percentOf(gpu.utilization) : null;
  const hasDiscreteVram =
    !unifiedMemory &&
    gpu.memoryUsedBytes !== null &&
    gpu.memoryTotalBytes !== null &&
    gpu.memoryTotalBytes > 0;
  if (utilizationPercent === null && !hasDiscreteVram) return null;

  const temperatureCelsius =
    gpu.temperatureCelsius !== undefined ? Math.round(gpu.temperatureCelsius * 10) / 10 : null;

  return {
    name: gpu.name,
    utilizationPercent,
    memoryUsedBytes: hasDiscreteVram || unifiedMemory ? gpu.memoryUsedBytes : null,
    memoryTotalBytes: hasDiscreteVram ? gpu.memoryTotalBytes : null,
    memoryUsedPercent: hasDiscreteVram
      ? percentUsed(gpu.memoryUsedBytes!, gpu.memoryTotalBytes!)
      : null,
    temperatureCelsius,
    temperatureTone: gpuTemperatureTone(temperatureCelsius),
    unifiedMemory,
  };
}

/**
 * Summarizes host GPUs and discrete VRAM for Machine Load.
 * Keeps GPUs in stable server order and picks the busiest adapter for the GPU gauge so an idle
 * dGPU never hides a saturated iGPU.
 */
export function summarizeHostGpus(
  snapshot: Pick<HostResourcesSnapshot, "gpus">,
): HostGpuSummary | null {
  const raw = snapshot.gpus;
  if (!raw || raw.length === 0) return null;

  const seenNames = new Map<string, number>();
  const gpus: Array<HostGpuEntry> = [];
  for (const item of raw) {
    const entry = normalizeGpuEntry(item);
    if (entry === null) continue;
    const occurrence = seenNames.get(entry.name) ?? 0;
    seenNames.set(entry.name, occurrence + 1);
    gpus.push({ ...entry, key: `${entry.name}#${occurrence}` });
  }
  if (gpus.length === 0) return null;

  let primaryUtilization: HostGpuEntry | null = null;
  let gpuTone: HostResourceTone = null;
  const discreteVramGpus: Array<HostGpuEntry> = [];
  let usedBytes = 0;
  let totalBytes = 0;

  for (const gpu of gpus) {
    gpuTone = worstTone(gpuTone, gpu.temperatureTone);
    if (
      gpu.utilizationPercent !== null &&
      (primaryUtilization === null ||
        gpu.utilizationPercent > primaryUtilization.utilizationPercent! ||
        (gpu.utilizationPercent === primaryUtilization.utilizationPercent! &&
          !gpu.unifiedMemory &&
          primaryUtilization.unifiedMemory))
    ) {
      primaryUtilization = gpu;
    }
    if (gpu.memoryUsedPercent !== null) {
      discreteVramGpus.push(gpu);
      usedBytes += gpu.memoryUsedBytes!;
      totalBytes += gpu.memoryTotalBytes!;
    }
  }

  const vram: HostVramSummary | null =
    discreteVramGpus.length > 0
      ? {
          usedBytes,
          totalBytes,
          usedPercent: percentUsed(usedBytes, totalBytes),
          gpus: discreteVramGpus,
        }
      : null;

  return {
    gpus,
    primaryUtilization,
    gpuTone,
    vram,
  };
}
