import { expect, test } from "@playwright/test";

const HOOK_STATES = [
  "default",
  "warming_up",
  "oracle_pass",
  "waterfall_inspect",
] as const;

const VIEWPORTS = [
  { name: "desktop-1440", width: 1440, height: 900 },
  { name: "mobile-390", width: 390, height: 844 },
] as const;

test.describe("ActGuard Chaos & W3C Trace Console E2E", () => {
  for (const vp of VIEWPORTS) {
    for (const state of HOOK_STATES) {
      test(`renders ?state=${state} cleanly at ${vp.name} with 0 console errors and 0 overflow`, async ({
        page,
      }) => {
        const consoleErrors: string[] = [];
        const pageErrors: string[] = [];

        page.on("console", (msg) => {
          if (msg.type() === "error") {
            consoleErrors.push(msg.text());
          }
        });
        page.on("pageerror", (err) => {
          pageErrors.push(err.message);
        });
        await page.addInitScript(() => {
          window.addEventListener("securitypolicyviolation", (ev) => {
            (window as unknown as { __cspViolations?: string[] }).__cspViolations ??= [];
            (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
              `${ev.violatedDirective}:${ev.blockedURI}`,
            );
          });
        });

        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.goto(`/?state=${state}`, { waitUntil: "networkidle" });
        await page.waitForSelector(`[data-console-state="${state}"]`);

        await expect(
          page.getByRole("heading", { name: "ActGuard Chaos & Trace Console" }),
        ).toBeVisible();
        await expect(page.getByTestId("suite-nav-strip")).toBeVisible();
        await expect(page.getByTestId("suite-link-actguard")).toHaveAttribute(
          "href",
          "https://actguard-console.basespan.workers.dev",
        );
        await expect(page.getByTestId("suite-link-veriledger")).toHaveAttribute(
          "href",
          "https://veriledger-edge.basespan.workers.dev",
        );
        await expect(page.getByTestId("suite-link-chaos-bench")).toHaveAttribute(
          "aria-current",
          "page",
        );
        await expect(page.getByTestId("suite-link-turnbench-rtc")).toHaveAttribute(
          "href",
          "https://turnbench-rtc.basespan.workers.dev",
        );

        if (state === "warming_up") {
          await expect(page.getByTestId("warmup-banner")).toContainText(
            "202 Accepted",
          );
          await expect(page.getByTestId("cancel-warmup-btn")).toBeVisible();
        } else if (state === "oracle_pass") {
          await expect(page.getByTestId("oracle-verdict-badge")).toContainText(
            "PASS",
          );
          await expect(page.getByTestId("replay-badge")).toContainText(
            "0 NEW WRITES",
          );
        } else if (state === "waterfall_inspect") {
          await expect(page.getByTestId("span-inspector")).toContainText(
            "[REDACTED]",
          );
        } else {
          await expect(page.getByTestId("trace-waterfall")).toBeVisible();
          await expect(page.getByTestId("artifact-explorer")).toBeVisible();
        }

        const overflow = await page.evaluate(
          () =>
            document.documentElement.scrollWidth >
            document.documentElement.clientWidth,
        );
        const cspViolations = await page.evaluate(
          () =>
            (window as unknown as { __cspViolations?: string[] })
              .__cspViolations ?? [],
        );
        expect(overflow).toBe(false);
        expect(cspViolations).toEqual([]);
        expect(consoleErrors).toEqual([]);
        expect(pageErrors).toEqual([]);
      });
    }
  }

  test("supports full interactive chaos run, 202 warm-up, idempotent replay, span drill-down, artifact tabs, and keyboard navigation", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/", { waitUntil: "networkidle" });

    // 1. Select preset-cold-start-202 and trigger 202 warming_up -> completed
    await page.getByTestId("preset-item-preset-cold-start-202").click();
    await page.getByTestId("run-preset-btn").click();
    await expect(page.getByTestId("warmup-banner")).toContainText(
      "202 Accepted",
    );
    await expect(page.getByTestId("oracle-verdict-banner")).toContainText(
      "preset-cold-start-202",
      { timeout: 10_000 },
    );

    // 2. Replay same idempotency_key to prove 0 double-writes
    await page.getByTestId("replay-preset-btn").click();
    await expect(page.getByTestId("replay-badge")).toContainText(
      "IDEMPOTENT REPLAY",
    );

    // 3. Click a waterfall span row via keyboard and inspect attributes
    const firstSpan = page.getByTestId("span-row-edge.gate.wake");
    await firstSpan.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("span-inspector")).toContainText("[REDACTED]");

    // 4. Switch Artifact Explorer tabs and assert real synced M4 manifest contents (zero M3 stubs)
    await expect(page.getByTestId("artifact-explorer")).toContainText(
      "33 synced manifests",
    );
    await expect(page.getByTestId("artifact-explorer")).toContainText(
      'appVersion: "0.1.0"',
    );
    await expect(page.getByTestId("artifact-explorer")).toContainText(
      "ActGuard exogenous chaos engine, W3C OpenTelemetry collector",
    );
    await page.getByTestId("artifact-tab-gcp").click();
    await expect(page.getByTestId("artifact-explorer")).toContainText(
      "infra/gcp/main.tf",
    );
    await expect(page.getByTestId("artifact-explorer")).toContainText(
      "google_cloud_run_v2_service",
    );
    await expect(page.getByTestId("artifact-explorer")).toContainText(
      "min_instance_count = 0",
    );
    await page.getByRole("button", { name: /infra\/gcp\/\.checkov\.yaml/ }).click();
    await expect(page.getByTestId("artifact-explorer")).toContainText(
      "soft-fail: false",
    );
    await page.getByTestId("artifact-tab-presets").click();
    await expect(page.getByTestId("artifact-explorer")).toContainText(
      "preset-http-500-burst",
    );

    // 5. Verify runtime pill, chDB Q1..Q4, RLVR binary grader, and Signed U4/U2a-CRJ workbench tabs
    await expect(page.getByTestId("runtime-pill")).toContainText("OFFLINE SIMULATOR");
    await expect(page.getByTestId("eval-analytics-workbench")).toBeVisible();
    await expect(page.getByTestId("chdb-panel")).toContainText("edge-sim");
    await page.getByTestId("workbench-tab-rlvr").click();
    await page.getByTestId("run-rlvr-btn").click();
    await expect(page.getByTestId("rlvr-reward-badge")).toContainText("reward = 1");
    await page.getByTestId("workbench-tab-signed").click();
    const signedPanel = page.getByTestId("signed-benchmarks-panel");
    await expect(signedPanel).toContainText("SIGNED · SHA-256 VERIFIED");
    await expect(signedPanel).toContainText("c3-standard-4");
    await expect(signedPanel).toContainText("1,900.68 RPS");
    await expect(signedPanel).toContainText("69,917 spans");
    await expect(signedPanel).toContainText("243.23 ms");
    await expect(signedPanel).toContainText("0.1612 ms");
    await expect(signedPanel).toContainText("TTFT p50=31.57 ms");
    await expect(signedPanel).toContainText("33.67 tok/s");
    await expect(signedPanel).toContainText("2979 MiB VRAM");

    // 6. Verify Tab navigation works across controls
    await page.keyboard.press("Tab");
    const hasFocusedElement = await page.evaluate(
      () => document.activeElement !== document.body,
    );
    expect(hasFocusedElement).toBe(true);
    expect(consoleErrors).toEqual([]);
  });
});
