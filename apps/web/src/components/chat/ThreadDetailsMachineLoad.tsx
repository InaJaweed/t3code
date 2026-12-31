import { useAtomValue } from "@effect/atom-react";
import {
  type HostGpuEntry,
  type HostGpuSummary,
  type HostThermalSummary,
  type HostVramSummary,
  type KnownThermalState,
  summarizeHostGpus,
  summarizeHostThermal,
} from "@t3tools/client-runtime/host-resources";
import {
  type HostStorageSummary,
  percentOf,
  summarizeHostStorage,
} from "@t3tools/client-runtime/host-storage";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HostPressureLevel,
  HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, plural, part } from "gt-react";
import { use, useState, useSyncExternalStore } from "react";

import { isPageInView, subscribePageInView } from "../../lib/documentActivity";
import { formatBytes } from "../../lib/formatBytes";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { HiddenThreadContext } from "./backgroundThread";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { UsageRow, type UsageTone } from "./ThreadDetailsUsage";

const IDLE_HOST_RESOURCES_ATOM = Atom.make(
  AsyncResult.initial<HostResourcesSnapshot, never>(),
).pipe(Atom.withLabel("thread-details:machine-load:idle"));

const toneOf = (level: HostPressureLevel | undefined): UsageTone =>
  level === "severe" ? "error" : level === "elevated" ? "warning" : null;

function formatTemperature(celsius: number): string {
  return Number.isInteger(celsius) ? `${celsius}°C` : `${celsius.toFixed(1)}°C`;
}

function useThermalStateLabel(state: KnownThermalState | null): string | null {
  const gt = useGT();
  switch (state) {
    case "nominal":
      return gt({ context: "host thermal state" })`Nominal`;
    case "fair":
      return gt({ context: "host thermal state" })`Fair`;
    case "serious":
      return gt({ context: "host thermal state" })`Serious`;
    case "critical":
      return gt({ context: "host thermal state" })`Critical`;
    case null:
      return null;
  }
}

function ThermalTooltip({
  thermal,
  stateLabel,
}: {
  readonly thermal: HostThermalSummary;
  readonly stateLabel: string | null;
}) {
  const gt = useGT();

  return (
    <>
      {thermal.temperatureCelsius !== null ? (
        <span className="text-foreground">
          {gt`Temperature: ${{ temp: formatTemperature(thermal.temperatureCelsius) }}`}
        </span>
      ) : stateLabel !== null ? (
        <span
          className={
            thermal.tone === "error"
              ? "text-error-foreground"
              : thermal.tone === "warning"
                ? "text-warning-foreground"
                : "text-foreground"
          }
        >
          {gt`Thermal state: ${{ state: stateLabel }}`}
        </span>
      ) : null}
      {thermal.temperatureCelsius !== null && stateLabel !== null ? (
        <span className="text-muted-foreground">{gt`Thermal state: ${{ state: stateLabel }}`}</span>
      ) : null}
      {thermal.label !== null ? (
        <span className="text-muted-foreground">{gt`Sensor: ${{ sensor: thermal.label }}`}</span>
      ) : null}
      {thermal.speedLimitPercent !== null ? (
        <span
          className={
            thermal.speedLimitPercent < 100 ? "text-warning-foreground" : "text-muted-foreground"
          }
        >
          {gt`CPU speed limit: ${{ percent: thermal.speedLimitPercent }}%`}
        </span>
      ) : null}
      {thermal.throttled && thermal.speedLimitPercent === null ? (
        <span className="text-warning-foreground">{gt`Thermal throttling active`}</span>
      ) : null}
      {thermal.tone === "error" ? (
        <span className="text-error-foreground">
          {gt`High thermal load may throttle or slow running agents.`}
        </span>
      ) : null}
    </>
  );
}

function GpuTooltip({
  summary,
  primary,
}: {
  readonly summary: HostGpuSummary;
  readonly primary: HostGpuEntry;
}) {
  const gt = useGT();
  const gpuCount = summary.gpus.length;

  return (
    <>
      <div className="flex flex-col gap-0.5">
        <span className="text-foreground">
          {gpuCount > 1 ? gt`${{ name: primary.name }} (+${{ more: gpuCount - 1 }})` : primary.name}
        </span>
        {gpuCount === 1 ? (
          <>
            <span className="text-muted-foreground">
              {gt`GPU utilization: ${{ percent: primary.utilizationPercent! }}%`}
            </span>
            {primary.unifiedMemory && primary.memoryUsedBytes !== null ? (
              <span className="text-muted-foreground">
                {gt`${{ used: formatBytes(primary.memoryUsedBytes) }} active unified memory`}
              </span>
            ) : primary.memoryUsedBytes !== null && primary.memoryTotalBytes !== null ? (
              <span className="text-muted-foreground">
                {gt`VRAM: ${{ used: formatBytes(primary.memoryUsedBytes) }} / ${{ total: formatBytes(primary.memoryTotalBytes) }} (${{ percent: primary.memoryUsedPercent ?? 0 }}%)`}
              </span>
            ) : null}
            {primary.temperatureCelsius !== null ? (
              <span className="text-muted-foreground">
                {gt`Temperature: ${{ temp: formatTemperature(primary.temperatureCelsius) }}`}
              </span>
            ) : null}
          </>
        ) : null}
      </div>
      {gpuCount > 1 ? (
        <div className="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-baseline gap-x-2.5 gap-y-0.5 border-t border-border/60 pt-1.5 tabular-nums">
          {summary.gpus.map((gpu) => (
            <div key={gpu.key} className="col-span-4 grid grid-cols-subgrid items-baseline">
              <span className="truncate text-foreground">{gpu.name}</span>
              <span className="whitespace-nowrap text-end text-foreground/80">
                {gpu.utilizationPercent !== null ? `${gpu.utilizationPercent}%` : "-"}
              </span>
              <span className="whitespace-nowrap text-end text-muted-foreground">
                {gpu.memoryUsedBytes !== null && gpu.memoryTotalBytes !== null
                  ? `${formatBytes(gpu.memoryUsedBytes)} / ${formatBytes(gpu.memoryTotalBytes)}`
                  : gpu.unifiedMemory && gpu.memoryUsedBytes !== null
                    ? formatBytes(gpu.memoryUsedBytes)
                    : ""}
              </span>
              <span
                className={
                  gpu.temperatureTone === "error"
                    ? "whitespace-nowrap text-end text-error-foreground"
                    : gpu.temperatureTone === "warning"
                      ? "whitespace-nowrap text-end text-warning-foreground"
                      : "whitespace-nowrap text-end text-muted-foreground"
                }
              >
                {gpu.temperatureCelsius !== null ? formatTemperature(gpu.temperatureCelsius) : ""}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

function VramTooltip({ vram }: { readonly vram: HostVramSummary }) {
  const gt = useGT();
  const gpuCount = vram.gpus.length;
  const isCombined = gpuCount > 1;
  const used = formatBytes(vram.usedBytes);
  const total = formatBytes(vram.totalBytes);
  const free = formatBytes(Math.max(0, vram.totalBytes - vram.usedBytes));

  return (
    <>
      <div className="flex flex-col gap-0.5">
        <span className="text-foreground">
          {isCombined
            ? gt`${{ free }} free across ${plural(
                { count: gpuCount },
                {
                  one: part`${{ count: gpuCount }} GPU`,
                  other: part`${{ count: gpuCount }} GPUs`,
                },
              )}`
            : gt`${{ free }} free of ${{ total }}`}
        </span>
        <span className="text-muted-foreground">
          {isCombined
            ? gt`${{ used }} / ${{ total }} used (${{ percent: vram.usedPercent }}%)`
            : gt`${{ percent: vram.usedPercent }}% used · ${{ name: vram.gpus[0]!.name }}`}
        </span>
      </div>
      {isCombined ? (
        <div className="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-3 gap-y-0.5 border-t border-border/60 pt-1.5 tabular-nums">
          {vram.gpus.map((gpu) => (
            <div key={gpu.key} className="col-span-3 grid grid-cols-subgrid items-baseline">
              <span className="truncate text-foreground">{gpu.name}</span>
              <span className="whitespace-nowrap text-end text-foreground/80">
                {`${formatBytes(gpu.memoryUsedBytes!)} / ${formatBytes(gpu.memoryTotalBytes!)}`}
              </span>
              <span className="whitespace-nowrap text-end text-muted-foreground">
                {`${gpu.memoryUsedPercent ?? 0}%`}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

function DiskTooltip({
  storage,
  diskPressure,
  pressureFreeBytes,
}: {
  readonly storage: HostStorageSummary;
  readonly diskPressure: HostPressureLevel | undefined;
  readonly pressureFreeBytes: number | null | undefined;
}) {
  const gt = useGT();
  const primaryFree = formatBytes(storage.primary.freeBytes);
  const primaryTotal = formatBytes(storage.primary.totalBytes);
  const diskCount = storage.disks.length;
  const hasWarning = diskPressure === "severe" || diskPressure === "elevated";
  const warningFreeBytes =
    storage.primarySource === "t3"
      ? pressureFreeBytes != null
        ? Math.min(storage.primary.freeBytes, pressureFreeBytes)
        : storage.primary.freeBytes
      : (pressureFreeBytes ?? null);
  const warningFree = warningFreeBytes === null ? null : formatBytes(warningFreeBytes);
  const singleDiskMatchesGauge =
    diskCount === 1 &&
    (storage.primarySource === "disks" ||
      (storage.disks[0]!.totalBytes === storage.primary.totalBytes &&
        storage.disks[0]!.freeBytes === storage.primary.freeBytes));
  const showDiskBreakdown = diskCount > 1 || (diskCount === 1 && !singleDiskMatchesGauge);

  let summaryHeadline: string;
  let summaryDetail: string;
  if (diskCount > 1 && storage.combined !== null) {
    const totalUsed = formatBytes(storage.combined.usedBytes);
    const totalCapacity = formatBytes(storage.combined.totalBytes);
    const totalFree = formatBytes(storage.combined.freeBytes);
    summaryHeadline = gt`${{ free: totalFree }} free across ${plural(
      { count: diskCount },
      {
        one: part`${{ count: diskCount }} disk`,
        other: part`${{ count: diskCount }} disks`,
      },
    )}`;
    summaryDetail = gt`${{ used: totalUsed }} / ${{ total: totalCapacity }} used (${{ percent: storage.combined.usedPercent }}%)`;
  } else if (singleDiskMatchesGauge) {
    summaryHeadline = gt`${{ free: primaryFree }} free of ${{ total: primaryTotal }}`;
    summaryDetail = gt`${{ percent: storage.primary.usedPercent }}% used · 1 disk · ${{ name: storage.disks[0]!.displayName }}`;
  } else {
    summaryHeadline = gt`${{ free: primaryFree }} free of ${{ total: primaryTotal }}`;
    summaryDetail = gt`${{ percent: storage.primary.usedPercent }}% used`;
  }

  return (
    <>
      {diskPressure === "severe" ? (
        <>
          <span className="text-error-foreground">
            {warningFree !== null
              ? gt`Almost out of disk space · ${{ free: warningFree }} free`
              : gt`Almost out of disk space`}
          </span>
          <span className="text-muted-foreground">
            {gt`Agents fail once the disk is full. Free space or remove unused worktrees.`}
          </span>
        </>
      ) : diskPressure === "elevated" ? (
        <span className="text-warning-foreground">
          {warningFree !== null
            ? gt`Running low on disk space · ${{ free: warningFree }} free`
            : gt`Running low on disk space`}
        </span>
      ) : null}
      <div
        className={
          hasWarning
            ? "mt-1.5 flex flex-col gap-0.5 border-t border-border/60 pt-1.5"
            : "flex flex-col gap-0.5"
        }
      >
        <span className="text-foreground">{summaryHeadline}</span>
        <span className="text-muted-foreground">{summaryDetail}</span>
      </div>
      {showDiskBreakdown ? (
        <div className="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-3 gap-y-0.5 border-t border-border/60 pt-1.5 tabular-nums">
          {storage.disks.map((disk) => (
            <div key={disk.mount} className="col-span-3 grid grid-cols-subgrid items-baseline">
              <span className="flex min-w-0 items-baseline gap-1.5">
                <span
                  dir={disk.displayName === disk.mount ? "ltr" : "auto"}
                  className="truncate text-foreground"
                >
                  {disk.displayName}
                </span>
                {disk.isT3Storage ? (
                  <span className="shrink-0 text-3xs text-muted-foreground">T3</span>
                ) : null}
              </span>
              <span className="whitespace-nowrap text-end text-foreground/80">
                {`${formatBytes(disk.usedBytes)} / ${formatBytes(disk.totalBytes)}`}
              </span>
              <span className="whitespace-nowrap text-end text-muted-foreground">
                {`${disk.usedPercent}%`}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** CPU, memory, disk, GPU/VRAM, and thermal gauges for a host snapshot. */
export function ThreadDetailsMachineLoadContent({
  snapshot,
  pressure,
}: {
  readonly snapshot: HostResourcesSnapshot;
  readonly pressure:
    | {
        readonly cpu?: HostPressureLevel;
        readonly memory?: HostPressureLevel;
        readonly disk?: HostPressureLevel;
        readonly io?: HostPressureLevel;
        readonly diskFreeBytes?: number | null;
      }
    | undefined;
}) {
  const gt = useGT();
  const thermal = summarizeHostThermal(snapshot);
  const thermalStateLabel = useThermalStateLabel(thermal?.thermalState ?? null);
  const usedMemory = snapshot.totalMemoryBytes - snapshot.availableMemoryBytes;
  const storage = summarizeHostStorage(snapshot);
  const gpuSummary = summarizeHostGpus(snapshot);
  const cpuTone = toneOf(pressure?.cpu);
  const ioTone = toneOf(pressure?.io);
  const ioDetail = gt`Some tasks are waiting for disk reads or writes.`;
  const thermalValue =
    thermal === null
      ? null
      : thermal.temperatureCelsius !== null
        ? `${Math.round(thermal.temperatureCelsius)}°C`
        : thermalStateLabel !== null
          ? thermal.speedLimitPercent !== null && thermal.speedLimitPercent < 100
            ? gt`${{ state: thermalStateLabel }} · ${{ percent: thermal.speedLimitPercent }}%`
            : thermalStateLabel
          : null;
  const thermalDescription =
    thermal === null
      ? []
      : [
          thermal.label !== null ? gt`Sensor: ${{ sensor: thermal.label }}` : null,
          thermal.temperatureCelsius !== null && thermalStateLabel !== null
            ? gt`Thermal state: ${{ state: thermalStateLabel }}`
            : null,
          thermal.speedLimitPercent !== null
            ? gt`CPU speed limit: ${{ percent: thermal.speedLimitPercent }}%`
            : null,
          thermal.throttled && thermal.speedLimitPercent === null
            ? gt`Thermal throttling active`
            : null,
        ].filter((detail): detail is string => detail !== null);
  return (
    <ThreadDetailsSection
      headingId="thread-details-machine-load-heading"
      title={gt`Machine load`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(1.5rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt({ context: "machine load row label" })`CPU`}
          fill={snapshot.cpuUtilization === null ? null : percentOf(snapshot.cpuUtilization)}
          tone={cpuTone}
          muted
          value={
            snapshot.cpuUtilization === null
              ? gt`Unavailable`
              : `${percentOf(snapshot.cpuUtilization)}%`
          }
          tooltip={
            <span className="text-foreground">
              {cpuTone === null
                ? gt`${plural(
                    { count: snapshot.cpuCount },
                    {
                      one: part`${{ count: snapshot.cpuCount }} CPU`,
                      other: part`${{ count: snapshot.cpuCount }} CPUs`,
                    },
                  )}`
                : gt`Some tasks are waiting for a free CPU.`}
            </span>
          }
        />
        <UsageRow
          label={gt({ context: "machine load row label" })`Memory`}
          fill={
            snapshot.totalMemoryBytes > 0 ? percentOf(usedMemory / snapshot.totalMemoryBytes) : null
          }
          tone={toneOf(pressure?.memory)}
          muted
          value={`${formatBytes(usedMemory)} / ${formatBytes(snapshot.totalMemoryBytes)}`}
          tooltip={
            <span className="text-foreground">
              {pressure?.memory === undefined || pressure.memory === "none"
                ? gt`${{ available: formatBytes(snapshot.availableMemoryBytes) }} available`
                : gt`Agents keep waiting while the system frees up memory.`}
            </span>
          }
        />
        {storage !== null ? (
          <UsageRow
            label={gt({ context: "machine load row label" })`Disk`}
            fill={storage.primary.usedPercent}
            tone={toneOf(pressure?.disk)}
            muted
            value={`${formatBytes(storage.primary.usedBytes)} / ${formatBytes(storage.primary.totalBytes)}`}
            ariaValue={gt`${{ used: formatBytes(storage.primary.usedBytes) }} of ${{ total: formatBytes(storage.primary.totalBytes) }} used, ${{ free: formatBytes(storage.primary.freeBytes) }} free`}
            tooltip={
              <DiskTooltip
                storage={storage}
                diskPressure={pressure?.disk}
                pressureFreeBytes={pressure?.diskFreeBytes}
              />
            }
          />
        ) : null}
        {gpuSummary?.primaryUtilization !== null && gpuSummary !== null ? (
          <UsageRow
            label={gt({ context: "machine load row label" })`GPU`}
            fill={gpuSummary.primaryUtilization.utilizationPercent}
            tone={gpuSummary.gpuTone}
            muted
            value={`${gpuSummary.primaryUtilization.utilizationPercent}%`}
            ariaValue={gt`${{ percent: gpuSummary.primaryUtilization.utilizationPercent ?? 0 }}%, ${{ name: gpuSummary.primaryUtilization.name }}`}
            tooltip={<GpuTooltip summary={gpuSummary} primary={gpuSummary.primaryUtilization} />}
          />
        ) : null}
        {gpuSummary?.vram !== null && gpuSummary !== null ? (
          <UsageRow
            label={gt({ context: "machine load row label" })`VRAM`}
            fill={gpuSummary.vram.usedPercent}
            tone={null}
            muted
            value={`${formatBytes(gpuSummary.vram.usedBytes)} / ${formatBytes(gpuSummary.vram.totalBytes)}`}
            ariaValue={gt`${{ used: formatBytes(gpuSummary.vram.usedBytes) }} of ${{ total: formatBytes(gpuSummary.vram.totalBytes) }} used`}
            tooltip={<VramTooltip vram={gpuSummary.vram} />}
          />
        ) : null}
        {thermal !== null && thermalValue !== null ? (
          <UsageRow
            label={
              thermal.temperatureCelsius !== null
                ? gt({ context: "machine load row label" })`Temp`
                : gt({ context: "machine load row label" })`Thermal`
            }
            fill={thermal.barFill}
            tone={thermal.tone}
            muted={thermal.barFill !== null}
            value={thermalValue}
            description={thermalDescription}
            tooltip={<ThermalTooltip thermal={thermal} stateLabel={thermalStateLabel} />}
          />
        ) : null}
        {ioTone !== null ? (
          <UsageRow
            label={gt({ context: "machine load row label" })`Disk I/O`}
            fill={null}
            tone={ioTone}
            value={
              ioTone === "error"
                ? gt({ context: "disk I/O wait time" })`High wait time`
                : gt({ context: "disk I/O wait time" })`Elevated wait time`
            }
            description={[ioDetail]}
            tooltip={ioDetail}
          />
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

/** CPU, memory and disk on the machine the thread runs on, colored by whether work there stalls. */
export function ThreadDetailsMachineLoad({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const hiddenThread = use(HiddenThreadContext);
  const view = useOwnerWindow();
  const inView = useSyncExternalStore(
    (listener) => subscribePageInView(listener, view),
    () => isPageInView(view),
  );
  const pollingActive = !hiddenThread && inView;
  const result = useAtomValue(
    pollingActive
      ? serverEnvironment.liveHostResources({ environmentId, input: { includeSensors: true } })
      : IDLE_HOST_RESOURCES_ATOM,
  );
  const pressure = useAtomValue(environmentHostPressureAtom, (pressures) =>
    pressures.get(environmentId),
  );
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );
  // A reconnecting query keeps its last sample, also briefly after it reconnects. Live gauges
  // stay hidden until a sample newer than the one held when the connection dropped arrives.
  const sample = result._tag === "Success" ? result.value : null;
  const [staleSample, setStaleSample] = useState<typeof sample>(null);
  if (!connected && sample !== null && sample !== staleSample) setStaleSample(sample);
  if (!connected || sample === null || sample === staleSample) return null;
  return <ThreadDetailsMachineLoadContent snapshot={sample} pressure={pressure} />;
}
