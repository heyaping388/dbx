# Fork 自动构建说明

原项目的工作流文件保持不动，本仓库专用的内容只放在 `.github/scripts/fork/` 和 `.github/workflows/fork-*.yml`，因此同步上游时不会冲突。

## 工作流

| 文件 | 作用 | 对应原项目 |
| --- | --- | --- |
| `fork-daily-release.yml` | 北京时间每天 02:15 检查，有新提交就建立草稿版本并触发构建 | Daily Beta Release |
| `fork-release.yml` | 构建全部平台，全部成功后自动发布 | Release |
| `fork-release-retry.yml` | 凌晨检查三次：构建失败时重试一次，GitHub 没有空闲机器时补跑缺少的作业 | Beta Retry Watchdog |
| `fork-ci.yml` | 推送和 PR 的 Linux 检查以及本目录的测试，手动运行时执行全部检查 | 原项目在自有 CNB 平台上执行 |

Windows 检查仍由原项目的 `ci.yml` 执行。

每个版本都从一次独立的「发布提交」构建：`prepare-source.mjs` 在这次提交里把更新地址和签名切换到本仓库。它只存在于版本标签上，不进入 `main`。

## 手动发布

在 GitHub 的 **Actions → Fork Daily Release → Run workflow** 中选择：

- `beta`：测试版，例如 `v0.6.86-beta.20261226.1`。
- `stable`：正式版，例如 `v0.6.86`，会成为 Latest，并更新镜像的 `latest` 标签。

构建失败时，草稿版本会保留。修好问题后，在 **Fork Release → Run workflow** 中选择 `main` 分支并填写草稿的标签，就能继续完成同一个版本。

不要手动推送 `v*` 标签：那会触发原项目的 `Release`，它需要原作者的密钥，在本仓库必然失败。

## 可选密钥

不配置任何密钥也能构建全部平台。在 **Settings → Secrets and variables → Actions** 中添加后，下次构建自动启用：

| Secret | 启用的功能 |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY_BASE64` | 应用内自动更新，更新来源为本仓库的 Releases；同时在正式版中提供麒麟包 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 上面的私钥设置了密码时填写 |
| `APPLE_CERTIFICATE`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_SIGNING_IDENTITY` | macOS 代码签名 |
| `APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID` | macOS 公证，需要先配置签名 |
| `SCCACHE_S3_BUCKET`、`SCCACHE_S3_ENDPOINT`、`SCCACHE_S3_REGION`、`SCCACHE_S3_KEY_PREFIX`、`SCCACHE_S3_ACCESS_KEY_ID`、`SCCACHE_S3_SECRET_ACCESS_KEY` | 用自己的 S3 兼容存储保存编译缓存，加快构建。不配置时使用 GitHub 的免费缓存，上限 10 GB，装不下全部平台 |

更新私钥用下面的命令生成，把私钥文件的全部内容填入 Secret，公钥会自动推导：

```sh
pnpm tauri signer generate -w dbx-updater.key
```

私钥要长期保存且不能提交到仓库：更换后，已安装的应用将无法再自动更新。

## 同步上游

用 GitHub 的 **Sync fork** 或在本地合并均可。原项目调整构建流程后，`Fork Daily Release` 会给出提醒，此时运行并提交：

```sh
node .github/scripts/fork/generate-workflows.mjs
node --test .github/scripts/fork/*.test.mjs
```

给原项目提 PR 时，要从上游的 `main` 新建分支，不要从本仓库的 `main` 新建，否则会带上这些文件。
