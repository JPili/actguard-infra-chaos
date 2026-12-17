"use client";

import React, { useEffect, useState } from "react";
import type {
  ManifestCategory,
  ManifestIndex,
  ManifestIndexItem,
} from "@/lib/contracts";
import { HYDRATED_MANIFEST_INDEX, PRESETS } from "@/lib/fixtures";
import { CopyIcon } from "./Icons";

type ExplorerTab = ManifestCategory | "presets";

const TABS: ReadonlyArray<{ id: ExplorerTab; label: string }> = [
  { id: "helm", label: "Helm Chart" },
  { id: "gcp", label: "GCP OpenTofu" },
  { id: "aws", label: "AWS OpenTofu" },
  { id: "docker", label: "Docker Sandbox" },
  { id: "presets", label: "Chaos Presets" },
];

export function ArtifactExplorer() {
  const [manifestIndex, setManifestIndex] = useState<ManifestIndex>(
    HYDRATED_MANIFEST_INDEX,
  );
  const [activeTab, setActiveTab] = useState<ExplorerTab>("helm");
  const [selectedPath, setSelectedPath] = useState<string>(
    HYDRATED_MANIFEST_INDEX.manifests[0]?.public_path ?? "",
  );
  const [fileContents, setFileContents] = useState<Record<string, string>>({});
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/manifests/index.json")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: ManifestIndex | null) => {
        if (!active || !data || !Array.isArray(data.manifests)) {
          return;
        }
        setManifestIndex(data);
        const firstForTab = data.manifests.find((m) => m.category === activeTab);
        if (firstForTab) {
          setSelectedPath(firstForTab.public_path);
        }
      })
      .catch(() => undefined);

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (activeTab === "presets") {
      return;
    }
    const items = manifestIndex.manifests.filter(
      (item) => item.category === activeTab,
    );
    const preferred =
      items.find(
        (i) =>
          i.source_path.endsWith("/main.tf") ||
          i.source_path.endsWith("/Chart.yaml") ||
          i.source_path.endsWith("/Dockerfile"),
      ) ?? items[0];
    if (preferred && !items.some((i) => i.public_path === selectedPath)) {
      setSelectedPath(preferred.public_path);
    }
  }, [activeTab, manifestIndex, selectedPath]);

  useEffect(() => {
    if (activeTab === "presets" || !selectedPath) {
      return;
    }
    if (fileContents[selectedPath] !== undefined) {
      return;
    }
    let active = true;
    fetch(selectedPath)
      .then((res) => (res.ok ? res.text() : null))
      .then((text) => {
        if (!active || text === null) {
          return;
        }
        setFileContents((prev) => ({ ...prev, [selectedPath]: text }));
      })
      .catch(() => undefined);

    return () => {
      active = false;
    };
  }, [activeTab, selectedPath, fileContents]);

  const tabItems: ManifestIndexItem[] =
    activeTab === "presets"
      ? []
      : manifestIndex.manifests.filter((m) => m.category === activeTab);

  const selectedManifest =
    tabItems.find((item) => item.public_path === selectedPath) ??
    tabItems[0] ??
    null;

  const displayedCode =
    activeTab === "presets"
      ? JSON.stringify(
          { schema: "actguard.presets.v1", presets: PRESETS },
          null,
          2,
        )
      : (selectedManifest && fileContents[selectedManifest.public_path]) ||
        "Loading manifest content...";

  const copyTargetKey =
    activeTab === "presets"
      ? "contracts/presets.v1.json"
      : selectedManifest?.source_path ?? "";

  const handleCopy = async () => {
    if (
      !displayedCode ||
      typeof navigator === "undefined" ||
      !navigator.clipboard
    ) {
      return;
    }
    try {
      await navigator.clipboard.writeText(displayedCode);
      setCopiedPath(copyTargetKey);
      setTimeout(() => setCopiedPath(null), 1500);
    } catch {
      // Clipboard write unavailable in restricted context
    }
  };

  const handleTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % TABS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + TABS.length) % TABS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = TABS.length - 1;
    }
    if (nextIndex === null) {
      return;
    }
    event.preventDefault();
    const nextTab = TABS[nextIndex]!;
    setActiveTab(nextTab.id);
    const nextBtn = event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(
      `[data-testid="artifact-tab-${nextTab.id}"]`,
    );
    nextBtn?.focus();
  };

  return (
    <section
      className="sheet-panel"
      aria-label="Infrastructure Manifest and Chaos Artifact Explorer"
      data-testid="artifact-explorer"
    >
      <div className="sheet-header">
        <div className="sheet-header-group">
          <h2 className="sheet-heading">
            Self-Host Manifest &amp; Chaos Artifact Explorer
          </h2>
          <span className="sheet-subtitle mono">
            {manifestIndex.total} synced manifests · 5 preset specs
          </span>
        </div>

        <div
          className="tab-bar"
          role="tablist"
          aria-label="Manifest Categories"
        >
          {TABS.map((tab, index) => {
            const isActive = tab.id === activeTab;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                className="tab-btn"
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, index)}
                data-testid={`artifact-tab-${tab.id}`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="artifact-body">
        <div className="artifact-file-list" aria-label="Artifact Files">
          {activeTab === "presets" ? (
            <div className="artifact-file-btn is-active" aria-current="true">
              <span className="preset-tag">contracts/presets.v1.json</span>
              <span className="waterfall-service">
                5 canonical non-LLM chaos/eval specs
              </span>
            </div>
          ) : (
            tabItems.map((item) => {
              const isSelected = selectedManifest?.id === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={isSelected ? "true" : undefined}
                  className={`artifact-file-btn${isSelected ? " is-active" : ""}`}
                  onClick={() => setSelectedPath(item.public_path)}
                >
                  <span className="preset-tag">{item.source_path}</span>
                  <span className="waterfall-service mono">
                    {item.bytes} B · sha256:{item.sha256.slice(0, 12)}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="artifact-viewer">
          <div className="artifact-viewer-bar">
            <span className="artifact-path-label">{copyTargetKey}</span>
            <button
              type="button"
              className="btn btn-compact"
              onClick={handleCopy}
            >
              <CopyIcon size={13} />
              {copiedPath === copyTargetKey ? "Copied" : "Copy Source"}
            </button>
          </div>
          <pre className="code-block">
            <code>{displayedCode}</code>
          </pre>
        </div>
      </div>
    </section>
  );
}
