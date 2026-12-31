import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { render } from "../../../test/render";
import {
  ThreadDetailsMachineLoad,
  ThreadDetailsMachineLoadContent,
} from "./ThreadDetailsMachineLoad";

const GiB = 1024 ** 3;
const ENV_ID = EnvironmentId.make("environment");

const baseSnapshot: HostResourcesSnapshot = {
  sampledAt: 1_700_000_000_000,
  cpuUtilization: 0.25,
  cpuCount: 8,
  availableMemoryBytes: 12 * GiB,
  totalMemoryBytes: 32 * GiB,
  diskFreeBytes: 200 * GiB,
  diskTotalBytes: 500 * GiB,
};

it("hides GPU, VRAM, and Temp rows when absent on older or headless hosts", async () => {
  await using _screen = await render(
    <div style={{ width: 268 }}>
      <ThreadDetailsMachineLoadContent snapshot={baseSnapshot} pressure={undefined} />
    </div>,
  );

  await expect.element(page.getByRole("img", { name: /^CPU:/ })).toBeVisible();
  await expect.element(page.getByRole("img", { name: /^Memory:/ })).toBeVisible();
  await expect.element(page.getByRole("img", { name: /^Disk:/ })).toBeVisible();
  await expect.element(page.getByRole("img", { name: /^GPU:/ })).not.toBeInTheDocument();
  await expect.element(page.getByRole("img", { name: /^VRAM:/ })).not.toBeInTheDocument();
  await expect.element(page.getByRole("img", { name: /^(Temp|Thermal):/ })).not.toBeInTheDocument();
});

it("renders GPU, VRAM, and Temp rows with multi-GPU tooltip details for duplicate adapters", async () => {
  await using _screen = await render(
    <div style={{ width: 268, marginLeft: 320 }}>
      <ThreadDetailsMachineLoadContent
        snapshot={{
          ...baseSnapshot,
          thermal: {
            temperatureCelsius: 64.8,
            label: "Package id 0",
          },
          gpus: [
            {
              name: "NVIDIA GeForce RTX 4090",
              utilization: 0.42,
              memoryUsedBytes: 14 * GiB,
              memoryTotalBytes: 24 * GiB,
              temperatureCelsius: 68,
            },
            {
              name: "NVIDIA GeForce RTX 4090",
              utilization: 0.1,
              memoryUsedBytes: 2 * GiB,
              memoryTotalBytes: 24 * GiB,
              temperatureCelsius: 54,
            },
          ],
        }}
        pressure={undefined}
      />
    </div>,
  );

  const gpuRow = page.getByRole("img", { name: /GPU: 42%, NVIDIA GeForce RTX 4090/ });
  const vramRow = page.getByRole("img", { name: /^VRAM:/ });
  const tempRow = page.getByRole("img", { name: /Temp: 65°C\. Sensor: Package id 0/ });

  await expect.element(gpuRow).toBeVisible();
  await expect.element(vramRow).toBeVisible();
  await expect.element(tempRow).toBeVisible();

  await userEvent.hover(gpuRow);
  await expect.element(page.getByText("NVIDIA GeForce RTX 4090 (+1)")).toBeVisible();
  await expect.element(page.getByText("68°C")).toBeVisible();
  await expect.element(page.getByText("54°C")).toBeVisible();

  await userEvent.hover(vramRow);
  await expect.element(page.getByText(/free across 2 GPUs/)).toBeVisible();

  await userEvent.hover(tempRow);
  await expect.element(page.getByText("Temperature: 64.8°C")).toBeVisible();
  await expect.element(page.getByText("Sensor: Package id 0")).toBeVisible();
});

it("renders macOS thermal state with CPU speed limit and hides dedicated VRAM on unified memory", async () => {
  await using _screen = await render(
    <div style={{ width: 268, marginLeft: 320 }}>
      <ThreadDetailsMachineLoadContent
        snapshot={{
          ...baseSnapshot,
          thermal: {
            temperatureCelsius: null,
            thermalState: "serious",
            speedLimitPercent: 75,
          },
          gpus: [
            {
              name: "Apple M3 Max",
              utilization: 0.18,
              memoryUsedBytes: 2 * GiB,
              memoryTotalBytes: null,
              unifiedMemory: true,
            },
          ],
        }}
        pressure={undefined}
      />
    </div>,
  );

  const thermalRow = page.getByRole("img", {
    name: /Thermal: Serious · 75%\. CPU speed limit: 75%/,
  });
  const gpuRow = page.getByRole("img", { name: /GPU: 18%, Apple M3 Max/ });

  await expect.element(thermalRow).toBeVisible();
  await expect.element(gpuRow).toBeVisible();
  await expect.element(page.getByRole("img", { name: /^VRAM:/ })).not.toBeInTheDocument();

  await userEvent.hover(gpuRow);
  await expect.element(page.getByText(/active unified memory/)).toBeVisible();

  await userEvent.hover(thermalRow);
  await expect.element(page.getByText("Thermal state: Serious")).toBeVisible();
  await expect.element(page.getByText("CPU speed limit: 75%")).toBeVisible();
});

it("hides live gauges while disconnected", async () => {
  const resourcesAtom = serverEnvironment.liveHostResources({
    environmentId: ENV_ID,
    input: { includeSensors: true },
  });
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(
        resourcesAtom,
        AsyncResult.success({
          ...baseSnapshot,
          thermal: { temperatureCelsius: 60 },
        }),
      ),
      Atom.initialValue(
        environmentPresentations.presentationsAtom,
        new Map([[ENV_ID, { connection: { phase: "reconnecting" } }]]) as never,
      ),
      Atom.initialValue(environmentHostPressureAtom, new Map()),
    ],
  });
  await using _screen = await render(
    <RegistryContext value={registry}>
      <ThreadDetailsMachineLoad environmentId={ENV_ID} />
    </RegistryContext>,
  );

  await expect.element(page.getByRole("img", { name: /^CPU:/ })).not.toBeInTheDocument();
  await expect.element(page.getByRole("img", { name: /^Temp:/ })).not.toBeInTheDocument();
});
