# AI Proofreader (Mozilla Thunderbird Extension)

Proofread emails directly inside Mozilla Thunderbird (**140+ ESR**) using any OpenAI-compatible AI model (OpenAI including GPT-5 / o-series reasoning models, Ollama, LM Studio, OpenRouter, or custom endpoints).

![AI Proofreader in Thunderbird: highlighted errors, the suggestion popover and the bar at the top](docs/screenshot.png)

## Features

- **Zero-body-DOM-mutation inline highlights**: Uses the CSS Custom Highlight API (`CSS.highlights`) so the highlights never inject `<span>` markup into your email body. By default they are text marker colors (pink = spelling, yellow = grammar, green = optional style/clarity); Settings → **Highlight Style** switches to wavy underlines (red, blue, purple), which look like Thunderbird's own spell checker. The floating Shadow DOM top bar is mounted outside `<body>` only while active, unmounted immediately when dismissed, and scrubbed on draft reopen and before every Send so no extension markup ever reaches recipients. *(Note: saving a draft while the bar is still open may capture an empty hidden overlay container in the draft until the draft is reopened or cleared.)*
- **Hover, click & keyboard popover**: Shows the category, clickable suggested fix (preserving rich formatting and native `Ctrl+Z` Undo), 1-sentence explanation (in Thunderbird's display language by default; Settings → **Explanation Language** can match the email or use a fixed language), **Ignore**, and **Always ignore** (saved to your local personal ignore list). Press **`Ctrl+Alt+N`** (customizable in Thunderbird) to jump directly to the next suggestion and focus its replacement button; press **`Escape`** to return focus to the editor.
- **Compact dismissible top bar**: One row in every stage (confirm, loading, results, error), in the same order: status · counts · model ▾ · thinking ▾ · time and tokens · skipped text … buttons · – ×. The same information always uses the same element: the model and thinking level are the same control in every bar (locked while a request runs), and one pill shows tok/s, tokens and the time (`≈ 6 s` before sending, `137 tok/s · 684 tok · 4.2 s / ≈ 7 s` while loading, counting up, `136 tok/s · 1934 tok · 14.4 s` afterwards). A narrow window first shortens the model name, the time pill and the skipped pill, then hides whole elements rather than wrapping. A second line appears only for something that needs attention (an error message, an encrypted or long draft, a rejected thinking level, a **Subject line** suggestion). **×** closes the bar and removes all highlights; during a request it stops the request.
- **Smart content extraction & clear scopes**:
  - **Compose toolbar button** and **`Ctrl+Alt+P`**: Proofreads the current selection if text is highlighted; otherwise proofreads the full email + Subject.
  - **Right-click → "Proofread selection with AI"**: Always proofreads only the selected text.
  - **Right-click → "Proofread email with AI"** and **Proofread automatically before Send**: Always proofreads the full email + Subject, even if text is currently selected.
  - Skips quoted replies (`<blockquote>`, `.moz-cite-prefix`), forwarded blocks (`.moz-forward-container`), and signatures (`.moz-signature`) in HTML mode; in plain-text compose mode, also skips `>` quoted lines and RFC 3676 `-- ` signatures, and shows what was skipped in the bar.
  - A pill such as **120 quoted skipped** says how many words of quoted or forwarded text were left out; clicking it sends the request again with them, for that request only (not in the check before sending). The signature always stays out. A reply with no text of your own yet offers to proofread the quoted text instead of "Nothing to proofread yet". A selection is marked with a **Selection** pill.
  - The text being sent is shaded **pale mint** from the confirm bar until the results arrive (and stays after an error until Retry or until the bar is closed), so you can see exactly what leaves your computer.
- **Privacy-first defaults**:
  - API keys and settings are stored strictly in `browser.storage.local` (never synced).
  - Confirmation prompt before sending text to non-localhost API endpoints (local servers like Ollama/LM Studio run without interruption). Pending confirmations persist in session RAM (`browser.storage.session`) across MV3 background unloads.
  - Distinct extra warning when proofreading drafts marked for **OpenPGP / S/MIME encryption** via an external API.
- **Reliable on slow and shared servers**:
  - Requests run in the background script, which the compose window keeps awake with a ping every 10 s; Thunderbird would otherwise unload it after 30 s idle and lose a running request.
  - A request that gets no response headers within 20 s, or an immediate HTTP 5xx, is sent again automatically (up to 3 attempts, all within the timeout; default 120 s). A response that is already streaming is never cut.
  - Errors name the model, say what failed (timeout, no response, rate limit, HTTP status, unreachable host, unreadable answer) and after how long. The error bar's status is short (**Timed out**, **No response**, **HTTP 503**, **Unreachable**, …) with the full message below it. **Retry** sends at once, reusing your confirmation for the same host; a timeout also offers **2× timeout**.
- **Thinking control & quick switching**: Settings → **Thinking** sets how long reasoning models think before they answer, and you can also change both the model and the thinking level directly inside the confirm, results, and error bars (the closed button shows only the level, e.g. **thinking Low**; **↻ Reload model list** at the end of the model list fetches the models from your server, and **Proofread** on the results bar runs a second pass, which often finds what the first one missed). A choice made in a bar is saved as the setting, and other open compose windows and Settings follow it. Each model keeps its own last thinking level, so switching models and back restores it. **Recommended** (the default) picks the lowest level per model from a built-in table of the GWDG models (e.g. `low` for GLM 5.3, which otherwise thinks at `max` and can run past the timeout; off for Qwen). **Model default** sends no level. If a server rejects a level, the check runs again without it, the add-on remembers this for that model, and the results bar says so. A timeout tells whether the model was still thinking.
- **Statistics**: Settings → **Statistics** shows one row per model and thinking level: checks, failures by kind (timeout, no response, HTTP error, background stopped, …), median and slowest-10 % duration, suggestions by category, and how many suggestions you applied or ignored (acceptance rate). Numbers only, never email text. **Export JSON** saves them for analysis; **Reset statistics** asks for a second click. The same durations drive the time estimate on the confirm and loading bars.
- **Debug log**: **Copy log** in the error bar (and **Copy debug log** in Settings → Diagnostics) copies the last 20 requests with timings, attempts, server answers and dropped suggestions, plus an explanation for an AI assistant. It never contains the API key; email text and model output are only included when you turn that on, and are kept only until Thunderbird closes.
- **Broad OpenAI-compatible provider support**: Quick-fill presets (OpenAI, Ollama, LM Studio, OpenRouter, Custom), optional API key, `/models` discovery + manual model entry, **Test Connection** using the same payload builder as proofreading, optional **model-default temperature** (empty by default for GPT-5 / o-series / reasoning model compatibility), targeted cause-specific retries, and collapsible Advanced settings.

## Installation in Thunderbird 140+ ESR

### Option 1: Install the `.xpi` package
1. Download `ai-proofreader.xpi` from the latest release on the [Releases](../../releases) page (or build it yourself, see [Building & Testing](#building--testing); it ends up in `dist/ai-proofreader.xpi`).
2. Open Thunderbird → **Tools → Add-ons and Themes** (`Ctrl+Shift+A`).
3. Click the gear icon (⚙) → **Install Add-on From File...** and select the file.

### Option 2: Load unpacked for development (zero build step)
1. Open Thunderbird → **Tools → Add-ons and Themes** → gear icon → **Debug Add-ons**.
2. Click **Load Temporary Add-on...**
3. Select `extension/manifest.json`.

## Configuration

1. Open **Add-ons and Themes** → **AI Proofreader** → **Preferences / Options** (or click **Open Settings** from the compose banner).
2. Pick a provider preset (e.g. **Ollama (Local)**, **LM Studio (Local)**, **OpenAI**, or **OpenRouter**).
3. Enter your API Base URL, API Key (optional for local servers), and Model Name (or click **Fetch Models**).
4. Click **Test Connection** and **Save Settings**.

## Privacy

- The add-on talks only to the API server you configure in Settings: to proofread and to list
  its models. There is no telemetry, no analytics and no other server.
- What it sends is the text being checked (your own text and the subject; quoted text,
  forwarded messages and the signature stay out unless you include them) plus your personal
  ignore list. For a server that is not on your own computer, it asks first and shows the
  host (on by default; Settings can turn it off); drafts marked for encryption get an extra
  warning.
- Settings, the API key, the ignore list and the statistics stay in Thunderbird's local
  storage on your computer and are never synced. The statistics hold numbers only, never
  email text.
- The debug log (the last 20 requests: timings, attempts, errors) is stored locally too. It
  never contains the API key. Email text and model answers are only logged if you turn that
  on, and then only until Thunderbird closes.

### Which model? (GWDG SAIA and KI-Connect benchmark, December 2026)

The add-on does not rate models; pick any model your provider offers. The benchmark below
was run against the models of GWDG's SAIA service and of KI-Connect (both OpenAI-compatible);
other providers were not tested. For the GWDG SAIA models, a benchmark of five test e-mails (German and English, 27 errors in total, one text
without errors) gave these results with the default prompt and the lowest thinking level:

| Model | Thinking | Errors found | False alarms | Median time per e-mail |
|---|---|---|---|---|
| deepseek-v4.1-flash-1017 | Low | 27 of 27 | 0 | 18 s |
| gemma-4-31b-it | Off | 26 of 27 | 0 | 13 s |
| qwen3.5-397b-a17b | Off | 26 of 27 | 1 | 6 s |
| glm-5.3 | Low | 25 of 27 | 0 | 6 s |

These four were the most accurate within a reasonable time. Other models were less
accurate, much slower (mistral-large-4-1t-a52b: median 40 s) or returned empty answers
(meta-llama-3.1-8b-instruct). Several older models are being retired by GWDG and refuse
access.

KI-Connect's three chat models scored lower, each with 2 false alarms: qwen-qwen3-8-27b
found 20 of 27 errors (thinking off, median 11 s), openai-gpt-oss-120b 18 of 27 (low, 8 s;
both its false alarms were in the error-free text) and mistralai-mistral-small-4-119b-2603
11 of 27 (off, 2 s). The full report is in [`bench/runs/2026-12-05/round0.html`](bench/runs/2026-12-05/round0.html).

Keep the thinking level at **Recommended**: more thinking made requests much slower without
finding more spelling or grammar errors.

## Keyboard Shortcuts

Shortcuts can be customized in Thunderbird under **Add-ons and Themes → ⚙ → Manage Extension Shortcuts**:
- **`Ctrl+Alt+P`** — Proofread the current email (or selected text if text is highlighted).
- **`Ctrl+Alt+N`** — Jump to the next proofreading suggestion and focus its replacement button.
- **`Escape`** — Close the suggestion popover and return focus to the email editor.

## Building & Testing

### Build `.xpi`
- **With Node.js (cross-platform, zero external tools required)**:
  ```bash
  npm run build
  ```
- **Windows (PowerShell, no Node.js required)**:
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts/build-xpi.ps1
  ```

### Run Unit Tests
Requires Node.js 22+ (no dependencies to install):
```bash
npm test
```

### Benchmark
Sends the test texts in `bench/corpus/` to models through the add-on's own request code and
scores the answers against the answer keys. It needs a `.env` file (never committed) with
`SAIA_API_BASE` and `SAIA_API_KEY` (GWDG SAIA, the default provider) and, for
`--provider kiconnect`, `KICONNECT_API_BASE` and `KICONNECT_API_KEY`.
```bash
npm run bench -- --models glm-5.3,gemma-4-31b-it --texts T1,T2   # default: every model, every text
npm run bench -- --provider kiconnect                            # writes round0-kiconnect.jsonl
node scripts/bench-report.mjs bench/runs/<date>/round0.jsonl bench/runs/<date>/round0-kiconnect.jsonl   # HTML report
```
Options: `--thinking <level,...>`, `--runs N`, `--parallel N` (default 2), `--timeout <s>`
(default 120), `--out <path>` and `--resume` (skip requests already in the output file).

## License

[MIT](LICENSE) © 2026 Fabian Kilpert
