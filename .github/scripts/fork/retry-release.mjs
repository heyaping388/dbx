#!/usr/bin/env node
// 自动补跑没有完成的构建，规则与原项目的 beta-retry-watchdog.mjs 一致：
//   - 只处理最近一次构建，两天以内，且版本仍是草稿
//   - 失败的构建只重试一次，再次失败留给人处理
//
// 与原项目的区别：GitHub 一时没有空闲机器时会取消作业，并把整次构建记为失败。
// 这与构建内容无关，再次遇到也继续补跑，不计入重试次数。手动取消的构建不会被重启。
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_AGE = 2 * 24 * 60 * 60 * 1000;
const NO_RUNNER = "not acquired by Runner";
/** 与原项目一样允许失败的可选产物，不影响发布。 */
export const OPTIONAL_JOB = "build-windows-7-static-browser";

/** 返回需要补跑的构建编号 run；不需要补跑时只有原因。 */
export function planRetry(gh, repo, now = Date.now()) {
  const [run] = gh("run", "list", "--repo", repo, "--workflow", "fork-release.yml", "--limit", "1", "--json", "databaseId,displayTitle,status,conclusion,attempt,createdAt");
  if (!run) return { reason: "还没有构建过。" };
  const name = `${run.displayTitle}（${run.databaseId}）`;
  if (run.status !== "completed") return { reason: `${name} 还在进行。` };
  if (run.conclusion === "success") return { reason: `${name} 已成功。` };
  if (now - Date.parse(run.createdAt) > MAX_AGE) return { reason: `${name} 已超过两天。` };

  // 运行名称由 fork-release.yml 的 run-name 决定，最后一段是版本标签。
  const tag = run.displayTitle.split(" ").at(-1);
  let release;
  try {
    release = gh("release", "view", tag, "--repo", repo, "--json", "isDraft");
  } catch {
    return { reason: `找不到版本 ${tag}，可能已被删除。` };
  }
  if (!release.isDraft) return { reason: `${tag} 已经发布。` };

  const { jobs } = gh("api", `repos/${repo}/actions/runs/${run.databaseId}/jobs?per_page=100`);
  const cancelled = jobs.filter((job) => job.conclusion === "cancelled");
  const waiting = cancelled.filter((job) => gh("api", `repos/${repo}/check-runs/${job.id}/annotations`).some(({ message }) => message.includes(NO_RUNNER)));
  if (waiting.length < cancelled.length || (run.conclusion === "cancelled" && !waiting.length)) return { reason: `${name} 已被取消。` };
  const failed = jobs.filter((job) => job.conclusion === "failure" && !job.name.startsWith(OPTIONAL_JOB));
  if (run.attempt > 1 && (failed.length || !waiting.length)) return { reason: `${name} 已经重试过，需要人工处理。` };
  const names = waiting.map((job) => job.name).join("、");
  return { run: run.databaseId, reason: `补跑 ${name}${names && `，没有分到机器的作业：${names}`}。` };
}

function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const { run, reason } = planRetry((...args) => JSON.parse(execFileSync("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })), repo);
  console.log(`::notice::${reason}`);
  if (run) execFileSync("gh", ["run", "rerun", String(run), "--repo", repo, "--failed"], { stdio: "inherit" });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
