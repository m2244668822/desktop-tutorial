# inbox-executor（路 B）

常駐輪詢 [[chatgpt-inbox]]：`status: queued` 且有 **Mechanical Actions** JSON 時，呼叫同目錄旁的 `vault_workspace_mcp` 執行；否則 `blocked`，改由 Cursor。

**不是**第二套 Agent；只是 Perob `services/` 下的機械執行器。

## 啟動

```bat
runtime\啟動 inbox-executor.cmd
```

單次：

```bat
runtime\跑 inbox-executor-once.cmd
```

環境變數：

| 變數 | 預設 | 意思 |
|---|---|---|
| `VAULT_WORKSPACE_ROOT` | vault 根 | 工作區 |
| `INBOX_POLL_MS` | 5000 | 輪詢間隔 |
| `INBOX_AUTO_APPROVE` | 0 | `1`＝L2+ 自動核准（只在信任契約時開） |

## ChatGPT 必寫區塊

在 inbox 契約下方加：

````markdown
## Mechanical Actions

```json
{
  "executor": "inbox-daemon",
  "auto_approve": false,
  "actions": [
    { "tool": "workspace.read", "args": { "path": "00 圖書館總覽.md" } }
  ]
}
```
````

寫入類（patch／create）若 `auto_approve=false`，需在 args 帶 `approval`，或先被 daemon blocked 後用回傳的 `diff_hash`／`action_id` 再 queued 一次。

## Transport (GitHub sync)

The canonical unattended path is the GitHub Actions workflow
`.github/workflows/inbox-local-executor.yml`. It polls `origin/main` every five
minutes, checks out an isolated Runner workspace, selects the highest-priority
queued task, and writes back only that task's Result.

This local transport remains available for a deliberately isolated checkout:

```bat
set INBOX_SYNC_PULL=1
set INBOX_SYNC_PUSH=0
node src/sync.js
```

Or: `runtime\跑 inbox-sync-once.cmd` / `runtime\啟動 inbox-sync-loop.cmd`.

Rules:

- `origin/main` is the canonical queue state.
- A local dirty `chatgpt-inbox.md` is never a reason to claim a task.
- `INBOX_SYNC_PUSH=1` is an explicit writeback mode. Do not use it in the
  primary dirty Vault.
- A remote `done` or `blocked` task is not re-run because a stale local copy
  still says `queued`.

## Executor Identity Contract

Agentic executor 的每次執行會產生獨立 `operation_id`，並寫入 done 或 blocked 的 Result。它識別一次執行；`task_id` 識別工作契約。重新執行同一 task 會取得新的 `operation_id`，方便把該次 Result 與執行證據對齊。

每次 `queued → running` 會先寫入 `Executor Claim`。Claim 與 Result 共用同一份 identity，至少包含：

- `executor_id`、`executor_type`、`executor_provider`、`executor_product`
- `executor_mode`、`executor_version`、`executor_capabilities`、`claimed_at`

目前執行者以主動宣告為準：可用 `INBOX_EXECUTOR_IDENTITY` JSON，或使用 `INBOX_EXECUTOR_*` 欄位。CLI／工具是否存在只代表 capability，不得推定為目前 executor。舊任務沒有 identity 欄位時仍可讀為 legacy；新 claim 與 Result 不一致則回傳 `executor_identity_mismatch`。
