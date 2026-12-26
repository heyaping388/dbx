#!/usr/bin/env node
// 决定下一个版本号，并生成发布说明。版本规则与原项目的每日测试版一致。
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const UPSTREAM = "t8y2/dbx";
const RELEASE_TAG = /^v(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d{8})\.(\d+))?$/;
const MAX_UPSTREAM_NOTES = 60;

function parse(tag) {
  const match = RELEASE_TAG.exec(tag);
  if (!match) return null;
  // 正式版排在同版本的所有测试版之后。
  const beta = match[4] ? [Number(match[4]), Number(match[5])] : [Infinity, Infinity];
  return [Number(match[1]), Number(match[2]), Number(match[3]), ...beta];
}

export function compareTags(left, right) {
  const [a, b] = [parse(left), parse(right)];
  const index = a.findIndex((part, position) => part !== b[position]);
  return index < 0 ? 0 : a[index] - b[index];
}

const newest = (tags) => tags.filter(parse).sort(compareTags).at(-1);

/**
 * @param source   源码中声明的版本，例如 0.6.85
 * @param stables  已发布的正式版标签，包含原项目的最新正式版
 * @param tags     本仓库已有的全部标签，包括构建失败后遗留的
 */
export function nextTag({ channel, requested = "", source, stables, tags, today }) {
  let version = requested.trim().replace(/^v/, "");
  if (!version) {
    const stable = newest(stables.filter((tag) => !tag.includes("-beta.")));
    const [major, minor, patch] = stable ? parse(stable) : [];
    const candidates = [`v${source}`, ...(stable ? [`v${major}.${minor}.${patch + 1}`] : [])];
    version = newest(candidates).slice(1);
  }
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`版本号必须是 X.Y.Z：${version}`);
  if (channel === "stable") {
    if (tags.includes(`v${version}`)) throw new Error(`v${version} 已经存在，请指定新的版本号。`);
    return `v${version}`;
  }
  const prefix = `v${version}-beta.${today}.`;
  const used = tags.filter((tag) => tag.startsWith(prefix)).map((tag) => Number(tag.slice(prefix.length)));
  return `${prefix}${Math.max(0, ...used) + 1}`;
}

const SECTIONS = { feat: "新功能", feature: "新功能", fix: "修复", hotfix: "修复", perf: "改进", refactor: "改进", style: "改进" };
const MAINTENANCE = new Set(["test", "tests", "chore", "ci", "build", "docs", "doc"]);

/** 维护类提交返回 null，不写进面向用户的说明。 */
export function classify(subject) {
  const match = /^([a-zA-Z]+)(?:\([^)]*\))?!?:\s*(.+)$/.exec(subject);
  if (!match) return { section: "改进", text: subject };
  const type = match[1].toLowerCase();
  return MAINTENANCE.has(type) ? null : { section: SECTIONS[type] ?? "改进", text: match[2] };
}

export function renderNotes({ repository, channel, sourceVersion, upstreamCommit, forkCommits, upstreamCommits, signing }) {
  const link = (repo, sha) => `[\`${sha.slice(0, 7)}\`](https://github.com/${repo}/commit/${sha})`;
  const kind = channel === "stable" ? "正式版" : "测试版";
  const lines = [
    `由 [${repository}](https://github.com/${repository}) 自动构建的${kind}，基于原项目 [${UPSTREAM}](https://github.com/${UPSTREAM}) ${sourceVersion}（${link(UPSTREAM, upstreamCommit)}）。`,
    "",
    "## 本仓库的改动",
    "",
  ];
  const own = forkCommits.filter(({ subject }) => classify(subject));
  lines.push(...(own.length ? own.map(({ sha, subject }) => `- ${subject}（${link(repository, sha)}）`) : ["与原项目相同，没有额外改动。"]));

  const synced = upstreamCommits.flatMap(({ sha, subject }) => {
    const entry = classify(subject);
    return entry ? [{ ...entry, sha }] : [];
  });
  if (synced.length) {
    lines.push("", "## 自上个版本以来同步的原项目更新");
    const shown = synced.slice(0, MAX_UPSTREAM_NOTES);
    for (const section of ["新功能", "改进", "修复"]) {
      const entries = shown.filter((entry) => entry.section === section);
      if (!entries.length) continue;
      lines.push("", `### ${section}`, "");
      for (const { text, sha } of entries) {
        const linked = text.replace(/\(#(\d+)\)$/, (_, number) => `([#${number}](https://github.com/${UPSTREAM}/pull/${number}))`);
        lines.push(linked === text ? `- ${text}（${link(UPSTREAM, sha)}）` : `- ${linked}`);
      }
    }
    if (synced.length > shown.length) lines.push("", `另有 ${synced.length - shown.length} 项更新未列出。`);
  }

  const install = [
    ...(signing.apple ? [] : ["- **macOS**：安装包没有经过 Apple 公证。拖入「应用程序」后，先在终端执行 `xattr -cr /Applications/DBX.app` 再打开。"]),
    ...(signing.windows ? [] : ["- **Windows**：安装包没有代码签名，SmartScreen 提示时选择「更多信息 → 仍要运行」。"]),
    ...(signing.updater ? [] : ["- **更新**：应用内更新已关闭，请从本仓库的 Releases 下载新版本。"]),
  ];
  if (install.length) lines.push("", "## 安装说明", "", ...install);
  return `${lines.join("\n")}\n`;
}

/** 去掉已被原项目采纳的改动：涉及的文件都与原项目相同，本仓库不再有差异。 */
export function dropAdopted(commits, git) {
  const differs = new Set(git("diff", "--name-only", "refs/remotes/upstream/main", "HEAD").split("\n"));
  return commits.filter(({ sha }) => git("show", "--format=", "--name-only", sha).split("\n").some((file) => differs.has(file)));
}

const run = (command, args) => execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
const git = (...args) => run("git", args);

function log(range) {
  return git("log", "--no-merges", "--format=%H%x1f%s%x1f%B%x1e", range)
    .split("\x1e")
    .map((record) => record.trim().split("\x1f"))
    .filter(([sha, , body]) => sha && !body.includes("[skip ci]"))
    .map(([sha, subject]) => ({ sha, subject }));
}

function main() {
  const { GITHUB_REPOSITORY: repository, CHANNEL: channel = "beta", REQUESTED_VERSION: requested = "", FORCE_BUILD: force } = process.env;
  git("fetch", "--quiet", "--no-tags", `https://github.com/${UPSTREAM}.git`, "+refs/heads/main:refs/remotes/upstream/main");

  const published = JSON.parse(run("gh", ["release", "list", "--repo", repository, "--exclude-drafts", "--limit", "200", "--json", "tagName"]))
    .map(({ tagName }) => tagName)
    .filter(parse);
  const official = JSON.parse(run("gh", ["release", "view", "--repo", UPSTREAM, "--json", "tagName"])).tagName;
  const sourceVersion = /^version\s*=\s*"([^"]+)"/m.exec(readFileSync("crates/dbx-web/Cargo.toml", "utf8"))[1];

  // 版本标签指向 main 之外的发布提交，它的父提交才是当时的 main。
  const previous = newest(published);
  const previousBase = previous && git("rev-parse", `${previous}^`);
  const changes = previousBase ? log(`${previousBase}..HEAD`) : null;
  const output = (values) => {
    const text = Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join("");
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text);
    process.stdout.write(text);
  };
  if (changes?.length === 0 && channel === "beta" && !requested && force !== "true") {
    console.log(`::notice::自 ${previous} 以来没有新提交，跳过本次构建。`);
    output({ skip: true });
    return;
  }

  const tag = nextTag({
    channel,
    requested,
    source: sourceVersion,
    stables: [...published, official],
    tags: git("tag", "--list", "v*").split("\n"),
    today: new Date().toISOString().slice(0, 10).replaceAll("-", ""),
  });
  // 应用按版本号判断是否有更新，发布更低的版本不会被任何人收到。
  if (previous && compareTags(tag, previous) <= 0) throw new Error(`${tag} 不高于已发布的 ${previous}。`);

  const forkCommits = log("refs/remotes/upstream/main..HEAD");
  const own = new Set(forkCommits.map(({ sha }) => sha));
  const notes = renderNotes({
    repository,
    channel,
    sourceVersion: `v${sourceVersion}`,
    upstreamCommit: git("merge-base", "HEAD", "refs/remotes/upstream/main"),
    forkCommits: dropAdopted(forkCommits, git),
    upstreamCommits: (changes ?? []).filter(({ sha }) => !own.has(sha)),
    signing: { apple: process.env.APPLE_SIGNING === "true", windows: process.env.WINDOWS_SIGNING === "true", updater: process.env.UPDATER === "true" },
  });
  writeFileSync(process.env.NOTES_FILE, notes);

  const [, major, minor, patch, date, sequence] = RELEASE_TAG.exec(tag);
  const title = `DBX ${major}.${minor}.${patch}${date ? ` Beta ${date}.${sequence}` : ""}`;
  output({ skip: false, tag, title });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
