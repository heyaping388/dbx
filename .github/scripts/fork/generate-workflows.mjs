#!/usr/bin/env node
// 从原项目的工作流生成 fork 版本。
//
// 原项目的工作流文件保持不动，因此同步上游时不会产生冲突；上游调整流程之后重新运行本脚本即可跟进：
//   node .github/scripts/fork/generate-workflows.mjs          重新生成
//   node .github/scripts/fork/generate-workflows.mjs --check  只检查是否过期
//
// 每处修改都必须恰好命中一次。上游改动导致命中失败时脚本会直接报错，而不是生成一份看似正常的文件。
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const workflowsDir = fileURLToPath(new URL("../../workflows/", import.meta.url));
const read = (name) => readFileSync(resolve(workflowsDir, name), "utf8").replace(/\r\n/g, "\n");

function replaceOnce(text, from, to, where) {
  const count = text.split(from).length - 1;
  if (count !== 1) throw new Error(`${where}: 预期命中 1 次，实际 ${count} 次：\n${from}`);
  return text.replace(from, () => to);
}

/** 把一段文本按「行首匹配」切块，并让紧邻其上的注释归属于后一块。 */
function splitBlocks(text, header, comment) {
  const blocks = [[]];
  for (const line of text.split("\n")) {
    if (header.test(line)) {
      const current = blocks.at(-1);
      let start = current.length;
      while (start > 0 && comment.test(current[start - 1])) start -= 1;
      blocks.push([...current.splice(start), line]);
    } else blocks.at(-1).push(line);
  }
  return blocks.map((lines) => lines.join("\n"));
}

class Job {
  constructor(name, text) {
    this.name = name;
    // 多行 needs 列表与步骤的缩进相同，因此只在 steps: 之后切分。
    const marker = "\n    steps:\n";
    const at = text.indexOf(marker);
    this.head = at < 0 ? text : text.slice(0, at) + marker.trimEnd();
    this.steps = at < 0 ? [] : splitBlocks(text.slice(at + marker.length), /^ {6}- /, /^ {6}#/).filter((block) => block !== "");
  }

  /** 修改作业头部（needs、if、env、permissions 等）。 */
  editHead(from, to) {
    this.head = replaceOnce(this.head, from, to, `作业 ${this.name}`);
    return this;
  }

  #index(name) {
    const matches = this.steps.flatMap((step, index) => (step.includes(`name: ${name}`) ? [index] : []));
    if (matches.length !== 1) throw new Error(`作业 ${this.name}: 预期有 1 个步骤名以「${name}」开头，实际 ${matches.length} 个`);
    return matches[0];
  }

  editStep(name, from, to) {
    const index = this.#index(name);
    this.steps[index] = replaceOnce(this.steps[index], from, to, `作业 ${this.name} / 步骤 ${name}`);
    return this;
  }

  replaceStep(name, text) {
    this.steps[this.#index(name)] = text;
    return this;
  }

  insertAfter(name, text) {
    this.steps.splice(this.#index(name) + 1, 0, text);
    return this;
  }

  removeSteps(...names) {
    for (const name of names) this.steps.splice(this.#index(name), 1);
    return this;
  }

  toString() {
    return [this.head, ...this.steps].join("\n");
  }
}

class Workflow {
  constructor(source) {
    const text = read(source);
    const marker = "\njobs:\n";
    const [, ...blocks] = splitBlocks(text.slice(text.indexOf(marker) + marker.length), /^ {2}[\w-]+:$/, /^ {2}#/);
    this.source = source;
    this.originalHeader = text.slice(0, text.indexOf(marker));
    this.jobs = new Map(
      blocks.map((block) => {
        const name = /^ {2}([\w-]+):$/m.exec(block)[1];
        return [name, new Job(name, block)];
      }),
    );
  }

  job(name) {
    const job = this.jobs.get(name);
    if (!job) throw new Error(`${this.source}: 找不到作业 ${name}`);
    return job;
  }

  removeJobs(...names) {
    for (const name of names) {
      this.job(name);
      this.jobs.delete(name);
    }
  }

  /**
   * sccache 默认空闲 10 分钟就退出，而编译主程序这一步可能更久，期间没有新请求，构建会因此中断。
   * 原项目只在使用自有 S3 缓存时关闭了这个限制，这里对所有使用 sccache 的作业关闭。
   */
  keepCompilerCacheAlive() {
    const wrapper = "      RUSTC_WRAPPER: sccache\n";
    for (const job of this.jobs.values()) {
      if (job.head.includes(wrapper) && !job.head.includes("SCCACHE_IDLE_TIMEOUT")) job.editHead(wrapper, `${wrapper}      SCCACHE_IDLE_TIMEOUT: "0"\n`);
    }
  }

  render(header) {
    const banner = `# 由 .github/scripts/fork/generate-workflows.mjs 根据 ${this.source} 生成，请勿手工修改。\n`;
    const jobs = [...this.jobs.values()].map((job) => job.toString().replace(/\n+$/, "")).join("\n\n");
    return `${banner}${header.trim()}\n\njobs:\n${jobs}\n`;
  }
}

/** 多平台发布：与原项目构建相同的产物，未配置的密钥只跳过对应环节。 */
export function forkRelease() {
  const release = new Workflow("release.yml");

  // 驱动仓库、CNB 与 R2 是原项目的专用渠道；Nix 构建不产出安装包；插件版本号由原项目维护并随同步更新。
  release.removeJobs("nix-packaging", "bump-jdbc-plugin-version", "sync-release-to-cnb");

  release
    .job("release-ready")
    .editHead(
      `    outputs:
      agent_tag: \${{ steps.agents.outputs.tag }}
      agent_sha: \${{ steps.agents.outputs.sha }}
`,
      "",
    )
    .removeSteps(
      "Validate requested agent release source",
      "Checkout daily beta with agent history",
      "Detect unpublished driver changes",
      "Create DBX bot tag token",
      "Trigger Agents Release at the beta commit",
    );

  // 麒麟正式版的更新清单必须签名，因此没有密钥时只随测试版发布。
  release
    .job("kylin-beta")
    .editHead("if: contains(inputs.release_tag || github.ref_name, '-beta.')", "if: contains(inputs.release_tag, '-beta.') || inputs.updater")
    .editHead(
      "      source_ref: ${{ inputs.release_tag || github.ref }}",
      `      source_ref: \${{ inputs.release_tag || github.ref }}
    secrets:
      TAURI_SIGNING_PRIVATE_KEY_BASE64: \${{ secrets.TAURI_SIGNING_PRIVATE_KEY_BASE64 }}
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: \${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}`,
    );

  release
    .job("build")
    .editHead(
      `    env:
      CARGO_INCREMENTAL: "0"`,
      `    env:
      HAS_APPLE_CERTIFICATE: \${{ secrets.APPLE_CERTIFICATE != '' }}
      HAS_APPLE_NOTARIZATION: \${{ secrets.APPLE_ID != '' && secrets.APPLE_PASSWORD != '' && secrets.APPLE_TEAM_ID != '' }}
      CARGO_INCREMENTAL: "0"`,
    )
    .editStep(
      "Install Apple certificate (macOS)",
      "if: startsWith(matrix.platform, 'macos')",
      "if: startsWith(matrix.platform, 'macos') && env.HAS_APPLE_CERTIFICATE == 'true'",
    )
    .insertAfter(
      "Install Apple certificate (macOS)",
      `      # Tauri 只要看到这三个变量存在（即使为空）就会尝试公证，因此仅在配置齐全时导出。
      - name: Enable Apple notarization
        if: startsWith(matrix.platform, 'macos') && env.HAS_APPLE_CERTIFICATE == 'true' && env.HAS_APPLE_NOTARIZATION == 'true'
        env:
          APPLE_ID: \${{ secrets.APPLE_ID }}
          APPLE_PASSWORD: \${{ secrets.APPLE_PASSWORD }}
          APPLE_TEAM_ID: \${{ secrets.APPLE_TEAM_ID }}
        run: |
          for name in APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID; do
            echo "$name=\${!name}" >> "$GITHUB_ENV"
          done
`,
    )
    .editStep(
      "Build Tauri app",
      `          APPLE_SIGNING_IDENTITY: \${{ startsWith(matrix.platform, 'macos') && secrets.APPLE_SIGNING_IDENTITY || '' }}
          APPLE_ID: \${{ startsWith(matrix.platform, 'macos') && secrets.APPLE_ID || '' }}
          APPLE_PASSWORD: \${{ startsWith(matrix.platform, 'macos') && secrets.APPLE_PASSWORD || '' }}
          APPLE_TEAM_ID: \${{ startsWith(matrix.platform, 'macos') && secrets.APPLE_TEAM_ID || '' }}`,
      `          # 没有证书时使用临时签名「-」：Apple 芯片拒绝运行完全未签名的程序。
          APPLE_SIGNING_IDENTITY: \${{ startsWith(matrix.platform, 'macos') && (secrets.APPLE_SIGNING_IDENTITY || '-') || '' }}`,
    );

  release.job("build-windows").editStep(
    "Upload Windows portable ZIP",
    `          Compress-Archive -Path (Join-Path $portableDir "*") -DestinationPath $zipName -Force
`,
    `          Compress-Archive -Path (Join-Path $portableDir "*") -DestinationPath $zipName -Force
          if ([string]::IsNullOrEmpty($env:TAURI_SIGNING_PRIVATE_KEY)) {
            gh release upload "\${env:RELEASE_TAG}" $zipName --repo "\${env:GITHUB_REPOSITORY}" --clobber
            exit $LASTEXITCODE
          }
`,
  );

  // 原项目把它视为可选产物：失败不影响发布，也不应让整次运行显示为失败。
  release.job("build-windows-7-static-browser").editHead("    runs-on: windows-2022\n", "    runs-on: windows-2022\n    continue-on-error: true\n");

  release
    .job("jdbc-plugin")
    .editHead("needs: [cleanup-release-signatures, bump-jdbc-plugin-version]", "needs: cleanup-release-signatures")
    .removeSteps("Apply automatic JDBC plugin version bump")
    .editStep("Add JDBC plugin metadata to latest.json", "latest.json\n        env:", "latest.json\n        if: inputs.updater\n        env:");

  release
    .job("publish")
    .removeSteps("Wait for the matching Agents Release")
    .replaceStep(
      "Promote stable release through Publish Packages",
      `      - name: Mark stable release as latest
        if: \${{ !contains(env.RELEASE_TAG, '-beta.') }}
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: gh release edit "\${RELEASE_TAG}" --repo "\${GITHUB_REPOSITORY}" --prerelease=false --latest
`,
    );

  // 应用的 Beta 更新通道读取固定版本 beta-latest 中的清单。
  release
    .job("publish-beta-manifest")
    .editHead(
      "if: startsWith(inputs.release_tag || github.ref_name, 'v') && contains(inputs.release_tag || github.ref_name, '-beta.')",
      "if: inputs.updater && contains(inputs.release_tag, '-beta.')",
    )
    .editStep("Download updater manifest", '--dir "$RUNNER_TEMP/manifest" --clobber', '--pattern latest.json --dir "$RUNNER_TEMP/manifest" --clobber')
    .removeSteps("Rewrite beta asset URLs to the beta R2 directory", "Keep latest five beta releases in R2")
    .replaceStep(
      "Publish beta manifest to R2",
      `      - name: Publish beta manifest
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
          set -euo pipefail
          if ! gh release view beta-latest --repo "$GITHUB_REPOSITORY" >/dev/null 2>&1; then
            gh release create beta-latest --repo "$GITHUB_REPOSITORY" --prerelease --latest=false \\
              --title "Beta 更新清单" --notes "供应用内 Beta 更新通道读取，安装包请从对应版本下载。"
          fi
          gh release upload beta-latest "$RUNNER_TEMP/manifest/latest.json" --repo "$GITHUB_REPOSITORY" --clobber
`,
    );

  // Docker 镜像发布到 GitHub 自带的镜像仓库，不需要额外账号。
  const login = (step) => `      - name: ${step}
        uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: \${{ github.repository_owner }}
          password: \${{ secrets.GITHUB_TOKEN }}
`;
  const packagesPermission = `    permissions:
      contents: read
      packages: write
`;
  release
    .job("docker")
    .editHead("    runs-on: ubuntu-latest\n", `    runs-on: ubuntu-latest\n${packagesPermission}`)
    .replaceStep("Login to Docker Hub", login("Login to GitHub Container Registry"))
    .editStep("Build and push Docker Hub by digest", "Build and push Docker Hub by digest", "Build and push by digest")
    .editStep("Build and push by digest", "id: build-dockerhub", "id: build")
    .editStep("Build and push by digest", "name=${{ secrets.DOCKERHUB_USERNAME }}/dbx,", "name=${{ env.FORK_IMAGE }},")
    .removeSteps("Login to CNB Registry", "Build and push CNB by digest", "Upload CNB digest")
    .replaceStep(
      "Export digests",
      `      - name: Export digest
        run: |
          mkdir -p /tmp/digests
          digest="\${{ steps.build.outputs.digest }}"
          touch "/tmp/digests/\${digest#sha256:}"
`,
    )
    .editStep("Upload Docker Hub digest", "name: Upload Docker Hub digest", "name: Upload digest")
    .editStep("Upload digest", "name: dockerhub-digests-", "name: image-digests-")
    .editStep("Upload digest", "path: /tmp/digests/dockerhub/*", "path: /tmp/digests/*");

  release
    .job("docker-manifest")
    .editHead("    runs-on: ubuntu-latest\n", `    runs-on: ubuntu-latest\n${packagesPermission}`)
    .editStep("Download Docker Hub digests", "name: Download Docker Hub digests", "name: Download digests")
    .editStep("Download digests", "path: /tmp/digests/dockerhub", "path: /tmp/digests")
    .editStep("Download digests", "pattern: dockerhub-digests-*", "pattern: image-digests-*")
    .replaceStep("Login to Docker Hub", login("Login to GitHub Container Registry"))
    .removeSteps("Download CNB digests", "Login to CNB Registry")
    .replaceStep(
      "Create manifest list and push",
      `      - name: Create manifest list and push
        run: |
          VERSION="\${{ steps.version.outputs.version }}"
          tags=("-t" "\${FORK_IMAGE}:\${VERSION}")
          if [[ "\${VERSION}" != *-beta.* ]]; then
            tags+=("-t" "\${FORK_IMAGE}:latest")
          fi
          docker buildx imagetools create "\${tags[@]}" \\
            $(cd /tmp/digests && printf "\${FORK_IMAGE}@sha256:%s " *)
`,
    );

  release
    .job("fnos-package")
    .editStep(
      "Build versioned fnOS package",
      'DBX_FNOS_VERSION="${DBX_FNOS_VERSION#v}" ./deploy/fnos/build.sh',
      'DBX_FNOS_VERSION="${DBX_FNOS_VERSION#v}" DBX_FNOS_IMAGE="${FORK_IMAGE}:${DBX_FNOS_VERSION#v}" ./deploy/fnos/build.sh',
    );

  release.keepCompilerCacheAlive();
  return release.render(`
name: Fork Release
run-name: Fork Release \${{ inputs.release_tag }}

on:
  workflow_dispatch:
    inputs:
      release_tag:
        description: "要构建的草稿版本标签，由 Fork Daily Release 自动传入"
        required: true
        type: string
      updater:
        description: "已配置更新签名密钥，生成自动更新清单"
        type: boolean
        default: false

permissions:
  contents: write

env:
  RELEASE_TAG: \${{ inputs.release_tag }}
  FORK_IMAGE: ghcr.io/\${{ github.repository }}
`);
}

// 原项目在 7d78bffa1 把 Linux 检查迁到了自有的 CNB 平台，GitHub 上只保留 Windows 检查。
// fork 用不了那套平台，这里恢复迁移前的条件；Windows 检查仍由上游的 CI 工作流执行。
// 按改动范围选择的检查在手动运行时全部执行，便于同步上游后一次性确认。
const changed = (area) => `needs.changes.outputs.${area} == 'true' || github.event_name == 'workflow_dispatch'`;
const LINUX_CHECKS = {
  "frontend-checks": changed("frontend"),
  "frontend-typecheck": changed("frontend"),
  "frontend-test": changed("frontend"),
  frontend: "always() && !cancelled()",
  "github-scripts": changed("github_scripts"),
  packages: changed("packages"),
  "rust-fmt-clippy": "needs.changes.outputs.rust == 'true'",
  "rust-test": "needs.changes.outputs.rust == 'true'",
  rust: "always() && !cancelled()",
  jdbc: changed("jdbc"),
  "offline-jdbc-release": changed("offline_jdbc"),
  "nix-packaging": changed("nix"),
  agents: "always() && !cancelled()",
  "fast-checks": "needs.changes.outputs.fast == 'true'",
  "agent-checks": "needs.changes.outputs.agents == 'true'",
  "agent-java": "needs.changes.outputs.agent_java == 'true'",
  "agent-rust": "needs.changes.outputs.agent_rust_changed == 'true'",
  "agent-go": "needs.changes.outputs.agent_go_changed == 'true'",
  "agent-integration": "needs.changes.outputs.agent_integration_changed == 'true'",
};

/** 原项目在 CNB 上执行的 Linux 检查。 */
export function forkCi() {
  const ci = new Workflow("ci.yml");
  ci.removeJobs("windows-standard-check", "windows-win7-bundle", "duckdb-windows-driver", "ci");
  for (const [name, condition] of Object.entries(LINUX_CHECKS)) {
    const job = ci.job(name);
    job.head = job.head.replace(/^ {4}# .*CNB.*\n/m, "");
    job.editHead("if: ${{ false }}", `if: ${condition}`);
  }
  ci.keepCompilerCacheAlive();
  // 发布脚本会改写原项目源码中的特定位置，同步上游后在这里尽早发现不兼容。
  // 工作流是否需要重新生成只由 Fork Daily Release 提醒，不在这里判为失败。
  ci.jobs.set(
    "fork-scripts",
    `  fork-scripts:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7

      - name: Setup Node.js
        uses: actions/setup-node@v7
        with:
          node-version: 22

      - name: Fork release script tests
        run: node --test --test-skip-pattern="match the generator" .github/scripts/fork/*.test.mjs
`,
  );
  const header = replaceOnce(ci.originalHeader, "name: CI\n", "name: Fork CI\n", "ci.yml 头部");
  return ci.render(replaceOnce(header, "    branches: [ main ]\n\nconcurrency:", "    branches: [ main ]\n  workflow_dispatch:\n\nconcurrency:", "ci.yml 触发条件"));
}

const outputs = { "fork-release.yml": forkRelease, "fork-ci.yml": forkCi };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  let stale = false;
  for (const [name, generate] of Object.entries(outputs)) {
    const content = generate();
    let current = "";
    try {
      current = read(name);
    } catch {}
    if (current === content) continue;
    if (check) {
      stale = true;
      console.error(`${name} 已过期，请运行 node .github/scripts/fork/generate-workflows.mjs`);
    } else {
      writeFileSync(resolve(workflowsDir, name), content);
      console.log(`已生成 ${name}`);
    }
  }
  process.exitCode = stale ? 1 : 0;
}
