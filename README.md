> [!IMPORTANT]
> 此插件已迁至 [Criogaid/pi-extensions 的 pi-codex-compaction 目录](https://github.com/Criogaid/pi-extensions/tree/main/packages/pi-codex-compaction)。后续更新、使用说明和问题反馈请前往新仓库。
>
> Development has moved to [pi-codex-compaction in Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions/tree/main/packages/pi-codex-compaction). Please use the new repository for updates, installation instructions and issues.

<div align="center">
  <h1>pi-codex-compaction</h1>
  <p>
    <strong>Codex Remote Compaction V2 for <a href="https://github.com/earendil-works/pi">Pi</a>.</strong><br />
    Use your chat model for remote compaction and choose a separate model for text summaries.
  </p>
  <p>
    <a href="https://github.com/Criogaid/pi-codex-compaction/actions/workflows/ci.yml"><img src="https://github.com/Criogaid/pi-codex-compaction/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://www.npmjs.com/package/@criogaid/pi-codex-compaction"><img src="https://img.shields.io/npm/v/@criogaid/pi-codex-compaction" alt="npm version" /></a>
    <a href="https://www.npmjs.com/package/@criogaid/pi-codex-compaction"><img src="https://img.shields.io/npm/dm/@criogaid/pi-codex-compaction" alt="npm downloads" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/npm/l/@criogaid/pi-codex-compaction" alt="license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

## Quick start

```bash
pi install npm:@criogaid/pi-codex-compaction
```

Requires Pi 1.5.0 or later. Run `/compact` or let Pi compact automatically. V2 is on by default.

## How it works

| When | What happens |
| --- | --- |
| V2 succeeds | Pi saves an encrypted checkpoint and keeps recent messages. |
| V2 is off, unsupported, or fails before the first checkpoint | Pi writes a text summary. |
| V2 hits a temporary error with a compatible checkpoint | Pi keeps the checkpoint and summarizes only the new messages leaving the context window. |

If recovery would lose a checkpoint or the selected summary model fails, compaction stops. Your chat model and thinking level stay the same.

## Configuration

Open `/codex-compaction` to change these settings.

| Setting | Default | Effect |
| --- | --- | --- |
| `Remote Compaction V2` | On | Try V2 before text summarization. |
| `Codex reasoning effort updates` | Off | Send changes in reasoning effort as history items for chat and V2. |
| `Summary model` | Chat model | Choose a model and thinking level for text summaries only. |

The menu saves to `~/.pi/agent/extensions/pi-codex-compaction/config.json`. For manual edits, use Pi's provider and model IDs and run `/reload` to refresh chat settings. Omit `summaryModel` to use the chat model.

```json
{
  "version": 2,
  "remoteCompaction": { "enabled": true },
  "reasoningEffortUpdates": { "enabled": false },
  "summaryModel": {
    "provider": "openai-codex",
    "model": "gpt-6.1-sol",
    "thinkingLevel": "high"
  }
}
```

## Persistent mode

On `gpt-6.3-astra` with `openai-responses`, run `/persistent` to toggle persistent reasoning for this session. The footer shows `Persistent` and the time remaining. Switching models or reloading Pi turns it off.

With `pi-openai-ws`, the 24-hour budget renews on the first model request after each 12-hour interval in the same task. The [public Responses API](https://developers.openai.com/api/docs/guides/persistent-reasoning) manages its own deadline. Long runs can cost more.

## Custom gateways

By default, the extension tries V2 on `openai-responses` and `openai-codex-responses` when the model ID contains `gpt` (case-insensitive). To enable V2 for a different model ID, declare support in Pi's `models.json`.

```json
{
  "providers": {
    "custom-codex": {
      "baseUrl": "https://gateway.example.com/v1",
      "api": "openai-responses",
      "apiKey": "$CUSTOM_CODEX_API_KEY",
      "models": [
        { "id": "custom-model", "compat": { "remoteCompaction": { "protocol": "v2" } } }
      ]
    }
  }
}
```

For a custom route, set `remoteCompaction.endpoint` to a URL on the same origin as `baseUrl`.

## Limits

- Encrypted checkpoints require the same provider, API and endpoint. Turning V2 off keeps the checkpoint until the next text compaction, which drops its encrypted history.
- On the default `openai-responses` endpoint, V2 follows Pi's transport setting. With `auto` or `websocket-cached`, a compatible provider can send only new input. Custom compaction endpoints and `openai-codex-responses` use SSE.
- If another extension hides a tool without changing the tool list Pi reports, V2 may reuse its earlier declaration.
- Custom instructions after `/compact` apply only to text summaries.
- Disable the standalone `@criogaid/pi-codex-reasoning-effort` extension before enabling effort updates.

## Development

`npm ci --ignore-scripts`, `npm run typecheck`, `npm test`, `npm run pack:check`.

## License

[MIT](LICENSE)
