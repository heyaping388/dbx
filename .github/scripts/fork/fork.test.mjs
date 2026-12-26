// 运行：node --test .github/scripts/fork/*.test.mjs
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, scryptSync } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { forkCi, forkRelease } from "./generate-workflows.mjs";
import { compareTags, dropAdopted, nextTag, renderNotes } from "./plan-release.mjs";
import { derivePublicKey, prepareSource } from "./prepare-source.mjs";
import { OPTIONAL_JOB, planRetry } from "./retry-release.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const workflow = (name) => readFileSync(join(root, ".github/workflows", name), "utf8").replace(/\r\n/g, "\n");
const listed = (text, pattern) => [...new Set([...text.matchAll(pattern)].map((match) => match[1]))].sort();

test("committed workflows match the generator", () => {
  assert.equal(workflow("fork-release.yml"), forkRelease());
  assert.equal(workflow("fork-ci.yml"), forkCi());
});

test("fork release builds every platform of the original without its private channels", () => {
  const [original, fork] = [workflow("release.yml"), workflow("fork-release.yml")];
  for (const field of ["target", "platform", "arch"]) {
    const pattern = new RegExp(`^ +(?:- )?${field}: (.+)$`, "gm");
    assert.deepEqual(listed(fork, pattern), listed(original, pattern), field);
  }
  assert.doesNotMatch(fork, /CNB_|R2_|DOCKERHUB|MCP_RELEASE_TOKEN|DBX_BOT|release_agents/);
  for (const text of [fork, workflow("fork-ci.yml")]) {
    const jobs = new Set(listed(text.slice(text.indexOf("\njobs:\n")), /^ {2}([\w-]+):$/gm));
    const needs = [...text.matchAll(/^ {4}needs:(?: \[?([\w, -]+)\]?|((?:\n {6}- [\w-]+)+))$/gm)].flatMap((match) => (match[1] ?? match[2]).match(/[\w-]+(?=[,\]\s]|$)/g));
    for (const name of needs) assert.ok(jobs.has(name.replace(/^-+/, "")) || name === "-", `needs: ${name}`);
  }
});

test("long compilations never outlive the compiler cache server", () => {
  for (const name of ["fork-release.yml", "fork-ci.yml"]) {
    const jobs = workflow(name).split(/^(?= {2}[\w-]+:$)/m).filter((job) => job.includes("RUSTC_WRAPPER: sccache"));
    assert.ok(jobs.length > 0, name);
    for (const job of jobs) assert.match(job.split("\n    steps:\n")[0], /^ {6}SCCACHE_IDLE_TIMEOUT: "0"$/m, `${name}: ${job.split("\n")[0]}`);
  }
});

test("versions follow the daily beta rules of the original", () => {
  const base = { source: "0.6.85", stables: ["v0.6.85"], tags: [], today: "20261226" };
  assert.equal(nextTag({ ...base, channel: "beta" }), "v0.6.86-beta.20261226.1");
  assert.equal(nextTag({ ...base, channel: "beta", tags: ["v0.6.86-beta.20261226.1", "v0.6.86-beta.20261226.10"] }), "v0.6.86-beta.20261226.11");
  assert.equal(nextTag({ ...base, channel: "beta", source: "0.7.0" }), "v0.7.0-beta.20261226.1");
  assert.equal(nextTag({ ...base, channel: "stable" }), "v0.6.86");
  assert.equal(nextTag({ ...base, channel: "stable", requested: "v1.0.0" }), "v1.0.0");
  assert.throws(() => nextTag({ ...base, channel: "stable", tags: ["v0.6.86"] }), /已经存在/);
  assert.throws(() => nextTag({ ...base, channel: "beta", requested: "1.0" }), /X\.Y\.Z/);
  const ordered = ["v0.6.85", "v0.6.86-beta.20261226.2", "v0.6.86-beta.20261226.10", "v0.6.86-beta.20261227.1", "v0.6.86"];
  assert.deepEqual([...ordered].reverse().sort(compareTags), ordered);
});

test("release notes separate fork changes from upstream updates", () => {
  const sha = (digit) => String(digit).repeat(40);
  const notes = renderNotes({
    repository: "someone/dbx",
    channel: "beta",
    sourceVersion: "v0.6.85",
    upstreamCommit: sha(0),
    forkCommits: [
      { sha: sha(1), subject: "fix(import): support hex literals" },
      { sha: sha(2), subject: "ci: build releases in the fork" },
    ],
    upstreamCommits: [
      { sha: sha(3), subject: "feat(grid): add a view (#42)" },
      { sha: sha(4), subject: "chore: bump versions" },
    ],
    signing: { apple: false, windows: true, updater: false },
  });
  assert.match(notes, /fix\(import\): support hex literals（\[`1111111`\]\(https:\/\/github\.com\/someone\/dbx\/commit\//);
  assert.match(notes, /### 新功能\n\n- add a view \(\[#42\]\(https:\/\/github\.com\/t8y2\/dbx\/pull\/42\)\)/);
  assert.match(notes, /xattr -cr/);
  assert.doesNotMatch(notes, /build releases in the fork|bump versions|SmartScreen/);
});

test("changes the original adopted are no longer listed as the fork's own", () => {
  const files = { adopted: "src/import.rs\ndocs/import.md", own: "src/import.rs\nsrc/network.rs" };
  const git = (command, ...args) => (command === "diff" ? "src/network.rs\n.github/workflows/fork-ci.yml" : files[args.at(-1)]);
  assert.deepEqual(dropAdopted([{ sha: "adopted" }, { sha: "own" }], git), [{ sha: "own" }]);
});

/** 按 tauri signer generate 的格式生成一对密钥。 */
function generateKey(password) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pub = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const seed = privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32);
  const [salt, id] = [randomBytes(32), Buffer.from("0a1b2c3d4e5f6071", "hex")];
  const body = Buffer.concat([id, seed, pub, randomBytes(32)]);
  const stream = scryptSync(password, salt, 104, { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
  const limits = Buffer.alloc(16);
  limits.writeBigUInt64LE(1048576n, 0);
  limits.writeBigUInt64LE(33554432n, 8);
  const raw = Buffer.concat([Buffer.from("EdScB2"), salt, limits, body.map((byte, index) => byte ^ stream[index])]);
  return { key: Buffer.from(`untrusted comment: rsign encrypted secret key\n${raw.toString("base64")}\n`).toString("base64"), id, pub };
}

test("the public key is derived from the signing key", () => {
  for (const password of ["", "secret"]) {
    const { key, id, pub } = generateKey(password);
    const [comment, body] = Buffer.from(derivePublicKey(key, password), "base64").toString().split("\n");
    assert.equal(comment, "untrusted comment: minisign public key: 71605F4E3D2C1B0A");
    assert.deepEqual(Buffer.from(body, "base64"), Buffer.concat([Buffer.from("Ed"), id, pub]));
  }
  assert.throws(() => derivePublicKey("bm90IGEga2V5"), /tauri signer generate/);
});

const EDITED = [
  "src-tauri/tauri.conf.json",
  "src-tauri/tauri.vsign.conf.json",
  "src-tauri/src/commands/update.rs",
  "crates/dbx-core/src/host/update.rs",
  "apps/desktop/src/composables/useAppUpdater.ts",
  "compat/kylin/shell/src/deb_update.rs",
  ".github/scripts/setup-vsign.ps1",
  ".github/scripts/vsign-sign.ps1",
  ".github/scripts/assert-authenticode.ps1",
];

function prepared(options, check) {
  const copy = mkdtempSync(join(tmpdir(), "dbx-fork-source-"));
  try {
    for (const path of EDITED) cpSync(join(root, path), join(copy, path), { recursive: true });
    prepareSource(copy, { repository: "someone/dbx", ...options });
    check((path) => readFileSync(join(copy, path), "utf8"), (path) => existsSync(join(copy, path)));
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

test("without a signing key the app can never install the original's updates", () => {
  prepared({}, (text) => {
    const config = JSON.parse(text("src-tauri/tauri.conf.json"));
    assert.equal(config.bundle.createUpdaterArtifacts, false);
    assert.equal(config.plugins.updater.pubkey, "");
    assert.equal(text("apps/desktop/.env.production"), "VITE_DBX_DISABLE_UPDATER=1\n");
    assert.match(text("apps/desktop/src/composables/useAppUpdater.ts"), /import\.meta\.env\.VITE_DBX_DISABLE_UPDATER === "1"/);
    assert.deepEqual(JSON.parse(text("src-tauri/tauri.vsign.conf.json")), {});
  });
});

test("with a signing key every update endpoint points at the fork", () => {
  const { key } = generateKey("");
  prepared({ signingKey: key, windowsSigning: true }, (text, exists) => {
    const config = JSON.parse(text("src-tauri/tauri.conf.json"));
    assert.equal(config.bundle.createUpdaterArtifacts, true);
    assert.equal(config.plugins.updater.pubkey, derivePublicKey(key));
    assert.deepEqual(config.plugins.updater.endpoints, ["https://github.com/someone/dbx/releases/latest/download/latest.json"]);
    assert.equal(exists("apps/desktop/.env.production"), false);
    assert.notDeepEqual(JSON.parse(text("src-tauri/tauri.vsign.conf.json")), {});
    for (const path of EDITED.filter((file) => /\.(rs|ts)$/.test(file))) {
      // 测试代码里的示例地址不影响运行。
      const shipped = text(path).split("#[cfg(test)]\nmod ")[0].replace(/#\[cfg\(test\)\]\n.*\n/g, "");
      assert.doesNotMatch(shipped, /github\.com\/(?:repos\/)?t8y2\/dbx\/releases|dl\.dbxio\.com\/releases|R2_CDN_BASE/, path);
    }
    assert.match(text("src-tauri/src/commands/update.rs"), /BETA_UPDATE_ENDPOINTS: \[&str; 1\] = \["https:\/\/github\.com\/someone\/dbx\/releases\/download\/beta-latest\/latest\.json"\]/);
  });
});

test("unfinished builds are retried unless a person has to look at them", () => {
  const now = Date.parse("2026-12-27T00:00:00Z");
  const plan = ({ run = {}, jobs = [], ...rest }) => {
    const { draft } = { draft: true, ...rest };
    const latest = { databaseId: 7, displayTitle: "Fork Release v0.6.86-beta.20261226.1", status: "completed", conclusion: "failure", attempt: 1, createdAt: "2026-12-26T18:15:00Z", ...run };
    const gh = (...args) => {
      const call = args.join(" ");
      if (call.startsWith("run list")) return [latest];
      if (call.startsWith("release view v0.6.86-beta.20261226.1 ") && draft !== undefined) return { isDraft: draft };
      if (call.includes("/actions/runs/7/jobs")) return { jobs: jobs.map((job, id) => ({ id, name: `job-${id}`, ...job })) };
      const id = /check-runs\/(\d+)\/annotations$/.exec(call)?.[1];
      if (id) return [{ message: jobs[id].note }];
      throw new Error(`unexpected call: ${call}`);
    };
    return planRetry(gh, "someone/dbx", now).run;
  };
  const failed = { conclusion: "failure" };
  const noRunner = { conclusion: "cancelled", note: "The job was not acquired by Runner of type hosted even after multiple attempts" };
  const byHand = { conclusion: "cancelled", note: "The run was canceled by @someone." };

  const optional = { conclusion: "failure", name: `${OPTIONAL_JOB} (x86_64)` };

  assert.equal(plan({ jobs: [failed] }), 7);
  assert.equal(plan({ run: { attempt: 2 }, jobs: [failed] }), undefined, "a second failure needs a person");
  assert.equal(plan({ run: { conclusion: "timed_out", attempt: 2 }, jobs: [] }), undefined);
  // GitHub reports the job as cancelled but the whole run as failed.
  assert.equal(plan({ jobs: [noRunner, optional] }), 7);
  assert.equal(plan({ run: { attempt: 3 }, jobs: [noRunner, optional] }), 7, "missing runners never count as an attempt");
  assert.equal(plan({ run: { attempt: 2 }, jobs: [noRunner, failed] }), undefined, "the other failure still needs a person");
  assert.equal(plan({ run: { conclusion: "cancelled" }, jobs: [noRunner, byHand] }), undefined, "a person cancelled it");
  assert.equal(plan({ run: { conclusion: "cancelled" }, jobs: [] }), undefined, "a person cancelled it before it started");
  assert.match(workflow("fork-release.yml"), new RegExp(`^  ${OPTIONAL_JOB}:\\n(?: {4}.*\\n)*? {4}continue-on-error: true$`, "m"));
  assert.equal(plan({ draft: false, jobs: [failed] }), undefined, "already published");
  assert.equal(plan({ draft: undefined, jobs: [failed] }), undefined, "the draft was deleted");
  assert.equal(plan({ run: { conclusion: "success" } }), undefined);
  assert.equal(plan({ run: { status: "in_progress", conclusion: "" } }), undefined);
  assert.equal(plan({ run: { createdAt: "2026-12-24T18:15:00Z" }, jobs: [failed] }), undefined, "too old");
});

test("documentation lists every fork workflow", () => {
  const readme = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "README.md"), "utf8");
  for (const name of ["fork-daily-release.yml", "fork-release.yml", "fork-release-retry.yml", "fork-ci.yml"]) assert.ok(readme.includes(name), name);
});
