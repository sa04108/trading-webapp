import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { StrategyArtifacts } from "../../src/server/modules/trading/infrastructure/strategy-artifacts.js";

const roots: string[] = [];
let sharedRoot: string;
let initialBuildRoot: string;
beforeAll(() => {
  sharedRoot = mkdtempSync(path.join(tmpdir(), "strategy-artifacts-build-"));
  initialBuildRoot = build(sharedRoot, "a".repeat(64));
});
afterAll(() => {
  if (sharedRoot) rmSync(sharedRoot, { recursive: true, force: true });
});
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function build(root: string, executionVersion: string): string {
  const buildRoot = path.join(root, "build");
  mkdirSync(buildRoot, { recursive: true });
  const versions = path.join(root, "versions.json");
  writeFileSync(versions, JSON.stringify({ executionVersion }));
  execFileSync(process.execPath, ["--input-type=module", "-e", 'import {buildTradingArtifacts} from "./scripts/build-trading-artifacts.mjs"; await buildTradingArtifacts({outputRoot:process.argv[1],runtimeVersionsPath:process.argv[2]})', buildRoot, versions], { cwd: process.cwd(), stdio: "pipe" });
  return buildRoot;
}

describe("strategy artifacts", () => {
  it("archives immutable bundles across builds and rejects tampering", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "strategy-artifacts-test-")); roots.push(root);
    const buildRoot = initialBuildRoot;
    const options = { dataRoot: path.join(root, "data"), buildRoot };
    const first = new StrategyArtifacts(options);
    const initial = first.list();
    expect(initial.length).toBeGreaterThan(0);
    const original = initial[0]!;
    expect(original.latest).toBe(true);
    const strategy = await first.load(original.strategyId, original.artifactHash);
    expect(strategy.version).toBe(original.version);
    const nextBuildRoot = build(root, "b".repeat(64));
    const restarted = new StrategyArtifacts({ ...options, buildRoot: nextBuildRoot });
    const old = restarted.list().find((item) => item.strategyId === original.strategyId && item.artifactHash === original.artifactHash);
    const current = restarted.list().find((item) => item.strategyId === original.strategyId && item.latest);
    expect(old?.latest).toBe(false);
    expect(current?.artifactHash).not.toBe(original.artifactHash);
    expect((await restarted.load(original.strategyId, original.artifactHash)).version).toBe(original.version);
    // list()는 캐시된 검증 결과를 재사용하되, 실제 실행 경로(bundlePath·load)는 디스크 변조를 매번 차단한다.
    writeFileSync(restarted.bundlePath(original.artifactHash), "tampered");
    expect(restarted.list().some((item) => item.artifactHash === original.artifactHash)).toBe(true);
    expect(() => restarted.bundlePath(original.artifactHash)).toThrow();
    await expect(restarted.load(original.strategyId, original.artifactHash)).rejects.toThrow();
  }, 30_000);
  it("rejects modified archived manifests and does not invent a current version", () => {
    const root = mkdtempSync(path.join(tmpdir(), "strategy-artifacts-test-")); roots.push(root);
    const buildRoot = initialBuildRoot;
    const options = { dataRoot: path.join(root, "data"), buildRoot };
    const catalog = new StrategyArtifacts(options);
    const artifact = catalog.list()[0]!;
    const manifest = path.join(root, "data", "trading-artifacts", artifact.artifactHash, "manifest.json");
    const content = JSON.parse(readFileSync(manifest, "utf8")) as { strategies: { version: string }[] };
    content.strategies[0]!.version = "altered";
    writeFileSync(manifest, JSON.stringify(content));
    expect(() => new StrategyArtifacts(options)).toThrow();
    const empty = new StrategyArtifacts({ dataRoot: path.join(root, "empty"), buildRoot: path.join(root, "missing") });
    expect(empty.list()).toEqual([]);
  }, 30_000);
});
