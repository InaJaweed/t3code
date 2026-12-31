import { describe, expect, it } from "vite-plus/test";
import { summarizeHostGpus, summarizeHostThermal } from "./hostResources.ts";

const GiB = 1024 ** 3;

describe("summarizeHostThermal", () => {
  it("returns null when thermal is absent or has neither temperature nor known thermal state", () => {
    expect(summarizeHostThermal({})).toBeNull();
    expect(
      summarizeHostThermal({
        thermal: { temperatureCelsius: null, thermalState: "unknown" },
      }),
    ).toBeNull();
  });

  it("maps temperature to bar fill and only alerts on throttling or extreme temperatures", () => {
    const normal = summarizeHostThermal({
      thermal: { temperatureCelsius: 60.4, label: "Package id 0" },
    });
    expect(normal).toEqual({
      temperatureCelsius: 60.4,
      barFill: 51,
      label: "Package id 0",
      thermalState: null,
      speedLimitPercent: null,
      throttled: false,
      tone: null,
    });

    // Raw temperature alone does not imply throttling on high-Tjmax laptops or SoCs.
    expect(summarizeHostThermal({ thermal: { temperatureCelsius: 97 } })?.tone).toBeNull();
  });

  it("surfaces macOS thermalState and speedLimitPercent without a bar fill", () => {
    const summary = summarizeHostThermal({
      thermal: {
        temperatureCelsius: null,
        thermalState: "serious",
        speedLimitPercent: 75,
      },
    });
    expect(summary).toEqual({
      temperatureCelsius: null,
      barFill: null,
      label: null,
      thermalState: "serious",
      speedLimitPercent: 75,
      throttled: true,
      tone: "warning",
    });

    expect(
      summarizeHostThermal({
        thermal: { temperatureCelsius: null, thermalState: "critical" },
      })?.tone,
    ).toBe("error");

    expect(
      summarizeHostThermal({
        thermal: { temperatureCelsius: null, thermalState: "nominal", speedLimitPercent: 100 },
      }),
    ).toMatchObject({ throttled: false, tone: null });
  });

  it("raises warning tone when Windows PDH reports throttling even at moderate temperatures", () => {
    const summary = summarizeHostThermal({
      thermal: { temperatureCelsius: 72, throttled: true },
    });
    expect(summary?.throttled).toBe(true);
    expect(summary?.tone).toBe("warning");
  });
});

describe("summarizeHostGpus", () => {
  it("returns null when no readable GPUs are present", () => {
    expect(summarizeHostGpus({})).toBeNull();
    expect(summarizeHostGpus({ gpus: [] })).toBeNull();
    expect(
      summarizeHostGpus({
        gpus: [
          {
            name: "Unreadable GPU",
            utilization: null,
            memoryUsedBytes: null,
            memoryTotalBytes: null,
          },
          {
            name: "Unified Memory Only",
            utilization: null,
            memoryUsedBytes: 2 * GiB,
            memoryTotalBytes: null,
            unifiedMemory: true,
          },
        ],
      }),
    ).toBeNull();
  });

  it("picks the busiest GPU so an idle dGPU does not hide a saturated iGPU while preserving order", () => {
    const summary = summarizeHostGpus({
      gpus: [
        {
          name: "NVIDIA GeForce RTX 4070",
          utilization: 0,
          memoryUsedBytes: 1 * GiB,
          memoryTotalBytes: 8 * GiB,
        },
        {
          name: "Intel Iris Xe Graphics",
          utilization: 0.97,
          memoryUsedBytes: null,
          memoryTotalBytes: null,
          unifiedMemory: true,
        },
      ],
    });

    expect(summary?.gpus.map((gpu) => gpu.name)).toEqual([
      "NVIDIA GeForce RTX 4070",
      "Intel Iris Xe Graphics",
    ]);
    expect(summary?.primaryUtilization?.name).toBe("Intel Iris Xe Graphics");
    expect(summary?.primaryUtilization?.utilizationPercent).toBe(97);
    expect(summary?.vram).toEqual({
      usedBytes: 1 * GiB,
      totalBytes: 8 * GiB,
      usedPercent: 13,
      gpus: [summary!.gpus[0]!],
    });
  });

  it("combines VRAM across multiple identical discrete GPUs without raising false VRAM alerts", () => {
    const summary = summarizeHostGpus({
      gpus: [
        {
          name: "NVIDIA GeForce RTX 4090",
          utilization: 0.42,
          memoryUsedBytes: 23 * GiB,
          memoryTotalBytes: 24 * GiB,
          temperatureCelsius: 91,
        },
        {
          name: "NVIDIA GeForce RTX 4090",
          utilization: 0.1,
          memoryUsedBytes: 1 * GiB,
          memoryTotalBytes: 24 * GiB,
          temperatureCelsius: 55,
        },
      ],
    });

    expect(summary?.gpus.map((gpu) => gpu.key)).toEqual([
      "NVIDIA GeForce RTX 4090#0",
      "NVIDIA GeForce RTX 4090#1",
    ]);
    expect(summary?.primaryUtilization?.utilizationPercent).toBe(42);
    expect(summary?.gpuTone).toBe("warning");
    expect(summary?.vram).toEqual({
      usedBytes: 24 * GiB,
      totalBytes: 48 * GiB,
      usedPercent: 50,
      gpus: summary!.gpus,
    });
  });

  it("handles Apple Silicon unified memory without showing a dedicated VRAM bar", () => {
    const summary = summarizeHostGpus({
      gpus: [
        {
          name: "Apple M3 Max",
          utilization: 0.18,
          memoryUsedBytes: 2 * GiB,
          memoryTotalBytes: null,
          unifiedMemory: true,
        },
      ],
    });

    expect(summary?.primaryUtilization).toMatchObject({
      name: "Apple M3 Max",
      utilizationPercent: 18,
      memoryUsedBytes: 2 * GiB,
      memoryTotalBytes: null,
      unifiedMemory: true,
    });
    expect(summary?.vram).toBeNull();
  });
});
