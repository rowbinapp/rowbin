// Compare release binaries with identical documents and separate disposable
// profiles. Draft transport is outside the save measurements.
import { strict as assert } from "node:assert";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { rpc } from "../../desktop/tests/bridge";
import { until } from "../../desktop/tests/service";

const mib = 1024 * 1024;
const versionCount = 30;

function fixture() {
  const bytes = Buffer.alloc(10 * mib);
  let state = 0x12345678;
  for (let i = 0; i < bytes.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[i] = i % 128 === 127 ? 10 : 32 + ((state >>> 0) % 95);
  }
  return bytes;
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return Number(((values[mid] + values[values.length - mid - 1]) / 2).toFixed(1));
}

async function benchmark(binary: string) {
  const cli = resolve(binary);
  assert(existsSync(cli), `Build the release CLI first: ${cli}`);
  const home = mkdtempSync(join(realpathSync(tmpdir()), "rb-versions-"));
  const env = { HOME: home, ROWBIN_HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin" };
  const path = join(home, "sample.txt");
  const doc = fixture();
  writeFileSync(path, doc);
  const service = Bun.spawn([cli, "service"], { env, stdout: "ignore", stderr: "inherit" });
  let measurements: Record<string, number>;
  try {
    // Each binary starts alone in a fresh profile and can use a different protocol.
    const protocol = await until(
      async () => {
        for (const name of readdirSync(home)) {
          const socket = /^workspace-v(\d+)\.sock$/.exec(name);
          if (socket) return Number(socket[1]);
        }
        return 0;
      },
      Boolean,
      30000,
    );
    const call = (op: string, args = {}) => rpc(home, { op, path, ...args }, protocol);
    await until(
      () => call("health").catch(() => null),
      (v) => v?.protocol === protocol,
      30000,
    );
    // Older builds always kept 30 versions. Match that workload on configurable builds.
    if ((await call("settings")).versionHistoryLimit !== undefined) {
      await call("setSettings", { name: "versionHistoryLimit", value: versionCount });
    }
    let revision = await call("diskRevision");
    const saves: number[] = [];
    for (let i = 1; i < versionCount; i++) {
      const offset = Math.floor((doc.length * i) / versionCount);
      doc[offset] = doc[offset] === 65 ? 66 : 65;
      const draft = await call("draft", { revision, base: revision, data: doc.toString("base64") });
      const start = performance.now();
      const saved = await call("save", { revision: draft.revision });
      saves.push(performance.now() - start);
      assert.equal(saved.revision, draft.revision);
      revision = saved.revision;
    }
    const { versions, usedBytes } = await call("versions");
    assert.equal(versions.length, versionCount);
    const database = join(home, "workspace.sqlite3");
    const databaseMiB = statSync(database).size / mib;
    const walMiB = existsSync(`${database}-wal`) ? statSync(`${database}-wal`).size / mib : 0;
    const restores: number[] = [];
    for (let i = versionCount - 1; i > 0; i -= 3) {
      const start = performance.now();
      const restored = await call("restoreVersion", { revision, version: versions[i].id });
      restores.push(performance.now() - start);
      assert.equal(restored.revision, versions[i].revision);
      revision = restored.revision;
    }
    measurements = {
      versions: versions.length,
      storedMiB: usedBytes / mib,
      databaseMiB,
      walMiB,
      firstSaveMs: Math.round(saves[0]),
      medianSaveMs: median(saves),
      medianRestoreMs: median(restores),
    };
  } finally {
    service.kill();
    await service.exited;
    rmSync(home, { recursive: true, force: true });
  }
  const peak = service.resourceUsage()?.maxRSS;
  assert(peak, "No peak memory reading for the service");
  console.log(JSON.stringify({ binary, ...measurements, peakRssMiB: peak / mib }));
  return measurements.storedMiB;
}

if (process.argv[2]) await benchmark(process.argv[2]);
const stored = await benchmark(process.argv[3] ?? "target/release/rowbin");
assert(stored < 20, `${versionCount} versions with localized edits must use less than 20 MiB`);
