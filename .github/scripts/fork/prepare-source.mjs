#!/usr/bin/env node
// 把发布源码切换到当前仓库：应用内更新、更新签名与 Windows 代码签名。
//
// 只作用于发布提交（版本标签指向的那次提交），不会写回 main，因此不影响与上游同步。
// 没有更新签名密钥时关闭应用内更新：否则应用会用原项目的安装包覆盖本仓库的构建。
import { scryptSync } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const UPSTREAM_RELEASES = "https://github.com/t8y2/dbx/releases/";

/**
 * 由 `tauri signer generate` 生成的私钥推导公钥，这样只需要配置一个密钥，两者也不会不匹配。
 * 私钥是 minisign 格式：算法头 6 字节、scrypt 盐 32 字节、两个参数各 8 字节，之后是加密的密钥体。
 */
export function derivePublicKey(privateKey, password = "") {
  const box = Buffer.from(privateKey.trim(), "base64").toString("utf8").split("\n");
  const raw = Buffer.from(box[1] ?? "", "base64");
  if (raw.length !== 158 || raw.toString("latin1", 0, 6) !== "EdScB2") {
    throw new Error("TAURI_SIGNING_PRIVATE_KEY_BASE64 不是 tauri signer generate 生成的私钥。");
  }
  const memoryLimit = Number(raw.readBigUInt64LE(46));
  const N = 2 ** Math.floor(Math.log2(memoryLimit / 1024));
  const stream = scryptSync(password, raw.subarray(6, 38), 104, { N, r: 8, p: 1, maxmem: memoryLimit * 2 + 1024 * 1024 });
  const body = Buffer.from(raw.subarray(54).map((byte, index) => byte ^ stream[index]));
  const keyId = body.subarray(0, 8);
  const publicKey = Buffer.concat([Buffer.from("Ed"), keyId, body.subarray(40, 72)]);
  const label = Buffer.from(keyId).reverse().toString("hex").toUpperCase().replace(/^0+/, "");
  return Buffer.from(`untrusted comment: minisign public key: ${label}\n${publicKey.toString("base64")}\n`).toString("base64");
}

function editJson(path, edit) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  edit(data);
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
}

function replaceAll(path, pairs) {
  let text = readFileSync(path, "utf8");
  for (const [from, to] of pairs) {
    if (!text.includes(from)) throw new Error(`${path} 中找不到 ${from}，上游的更新模块可能已调整，请同步修改 .github/scripts/fork/prepare-source.mjs。`);
    text = text.replaceAll(from, () => to);
  }
  writeFileSync(path, text);
}

export function prepareSource(root, { repository, signingKey = "", signingPassword = "", windowsSigning = false }) {
  const at = (path) => resolve(root, path);
  const updater = signingKey.trim() !== "";
  const releases = `https://github.com/${repository}/releases/`;

  editJson(at("src-tauri/tauri.conf.json"), (config) => {
    config.bundle.createUpdaterArtifacts = updater;
    config.plugins.updater.endpoints = [`${releases}latest/download/latest.json`];
    // 留空时任何更新包都无法通过校验，即使上游改动了更新入口也不会误装原项目的版本。
    config.plugins.updater.pubkey = updater ? derivePublicKey(signingKey, signingPassword) : "";
  });

  if (updater) {
    const stable = "latest/download/";
    const beta = "download/beta-latest/";
    replaceAll(at("src-tauri/src/commands/update.rs"), [
      ["https://dl.dbxio.com/releases/stable/latest.json", `${releases}${stable}latest.json`],
      ["https://dl.dbxio.com/releases/beta/latest.json", `${releases}${beta}latest.json`],
      ["https://dl.dbxio.com/releases/stable/latest/", `${releases}${stable}`],
      ["https://dl.dbxio.com/releases/beta/latest/", `${releases}${beta}`],
      [UPSTREAM_RELEASES, releases],
    ]);
    replaceAll(at("crates/dbx-core/src/host/update.rs"), [
      ["https://api.github.com/repos/t8y2/dbx/releases/", `https://api.github.com/repos/${repository}/releases/`],
      [UPSTREAM_RELEASES, releases],
      ["crate::R2_CDN_BASE", JSON.stringify(releases)],
      ['"releases/latest/latest.json"', `"${stable}latest.json"`],
      ['"releases/stable/latest.json"', `"${stable}latest.json"`],
      ['"releases/beta/latest.json"', `"${beta}latest.json"`],
    ]);
    replaceAll(at("apps/desktop/src/composables/useAppUpdater.ts"), [["https://github.com/t8y2/dbx/releases", releases.slice(0, -1)]]);
    replaceAll(at("compat/kylin/shell/src/deb_update.rs"), [["https://github.com/t8y2/dbx/releases", releases.slice(0, -1)]]);
  } else {
    writeFileSync(at("apps/desktop/.env.production"), "VITE_DBX_DISABLE_UPDATER=1\n");
  }

  if (!windowsSigning) {
    writeFileSync(at("src-tauri/tauri.vsign.conf.json"), "{}\n");
    for (const script of ["setup-vsign.ps1", "vsign-sign.ps1", "assert-authenticode.ps1"]) {
      writeFileSync(at(`.github/scripts/${script}`), 'param([string[]]$Path, [string]$FilePath)\nWrite-Host "Windows code signing is not configured; skipped."\n');
    }
  }
  return { updater };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { updater } = prepareSource(process.cwd(), {
    repository: process.env.GITHUB_REPOSITORY,
    signingKey: process.env.SIGNING_KEY,
    signingPassword: process.env.SIGNING_KEY_PASSWORD,
    windowsSigning: process.env.WINDOWS_SIGNING === "true",
  });
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `updater=${updater}\n`);
  console.log(updater ? "应用内更新已指向本仓库。" : "未配置更新签名密钥，应用内更新已关闭。");
}
