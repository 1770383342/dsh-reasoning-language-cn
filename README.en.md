# Chinese thinking

**English** | [简体中文](README.md)

Keeps model reasoning in Simplified Chinese inside DeepSeek Harness, so the thinking does not drift back to English when the topic or the question language changes.

## Contents

- [What it solves](#what-it-solves)
- [Install](#install)
- [Two mechanisms](#two-mechanisms)
- [How detection works](#how-detection-works)
- [Configuration](#configuration)
- [Compatibility and versions](#compatibility-and-versions)
- [Limits](#limits)
- [Tuning and disabling](#tuning-and-disabling)
- [Layout](#layout)
- [License](#license)

## What it solves

A model's thinking language follows the context: one English question or a technical topic and the reasoning slides back to English. A single prompt instruction is not reliable either, because every step of a turn can pick a different language. This bundle holds reasoning in Simplified Chinese with two mechanisms—a session-wide instruction plus a mid-session correction—while keeping code, commands, paths, and quoted text untranslated.

## Install

1. Requires **DeepSeek Harness 0.3.0-rc.2 or newer** (`engines.dsh: ^0.3.0-rc.2`).
2. In DSH, open **Plugins**, choose **Add plugin**, and select this repository directory.
3. Enable the row **Chinese thinking** (Chinese UI: 「中文思考」).

Disabling or removing the row stops the prompt instruction, the reminders, and the detection together, and leaves no session state behind.

## Two mechanisms

1. **Say it at session start.** The plugin registers a system-prompt section (`reasoning-language:instruction`), so the first model request of every session already carries the rule: think in Simplified Chinese, never translate code or paths, and follow the user when they ask for another language.
2. **Pull it back on drift.** While the session runs, the plugin reads each committed assistant reasoning block. When the block is judged non-Chinese, it queues one reminder into the **next** step's model context (a `notice`-form context, not a fake user message) asking the model to switch back from that point on. At most two reminders per turn by default.

## How detection works

The reasoning text is first stripped of fenced code blocks, inline code, long identifiers and paths, markdown quote blocks, and table rows. Character counts are then taken per writing system (Han, Latin, kana, hangul, Cyrillic, Arabic, Hebrew, Thai, Devanagari), and the checks run in order:

- **Other scripts**: kana, hangul, Cyrillic and the like reaching `minOtherScriptChars` characters and `minOtherScriptRatio` of the meaningful text → drift (Japanese, Korean, Russian, …). This path is not subject to the length floor.
- **No Chinese at all**: no Han character but at least six Latin letters → drift. This path is not subject to the length floor either, so a short `Let me check.` is corrected too.
- **Low Han ratio**: Han characters below `minChineseRatio` of the meaningful text → drift (English-dominated mixed writing).
- Everything else counts as Chinese; fewer than `minReasoningLength` meaningful characters or empty content is not judged.

Code, commands, paths, identifiers, logs, and quoted text are neither counted nor translated. Greek letters (α, β, λ) are treated as technical notation rather than Greek prose. The detection function `inspectReasoning` is exported as a pure function, so it can be imported directly in tests.

## Configuration

The plugin declares no `Config` schema, which is what lets it run with zero dependencies. Configuration therefore does not appear as a form on the Plugins page; override the row's `config` in the profile's `cordis.patch.yml` instead. The defaults work out of the box; write anything only when you need to change them:

```yaml
- id: reasoning-language-cn
  config:
    maxRemindersPerTurn: 1
```

| Field | Default | Meaning |
| --- | --- | --- |
| `instruction` | built-in text | Replaces the whole opening instruction in the system prompt |
| `reminder` | built-in text | Replaces the correction reminder; `{language}` becomes the detected language and `{target}` becomes `targetLanguage` |
| `targetLanguage` | `简体中文` | Target language name used in the reminder and its summary |
| `sectionOrder` | `400` | Position of the instruction in the system prompt |
| `minReasoningLength` | `16` | Fewer meaningful characters skip the Han-ratio check (the two fast paths above are not affected) |
| `minChineseRatio` | `0.12` | Minimum Han share of meaningful characters before it counts as drift |
| `minOtherScriptRatio` | `0.3` | Share threshold for other writing systems |
| `minOtherScriptChars` | `12` | Minimum characters in another script before that check applies |
| `maxRemindersPerTurn` | `2` | Reminder budget per turn; `0` keeps only the prompt instruction |
| `remindOnDrift` | `true` | Set to `false` to keep the instruction only |

Invalid values (wrong type, below the minimum) silently fall back to the defaults; strings do not take effect.

## Compatibility and versions

- Requires **DSH 0.3.0-rc.2 or newer**.
- 1.1.0 follows the 0.3 Agent shape: `Agent`'s public contract is only `{ id }` (the same id as its Session), and `agent.session` is no longer guaranteed. Detection state is therefore keyed by that id and cleaned up on `agent/disposed`, so entries do not grow with session history. Behavior is otherwise the same as 1.0.0.
- DSH 0.2.3 and earlier need the 1.0.0 form (`exec.agent.session`); this version no longer supports them.

## Limits

- A reminder lands on the **next** step: if a turn ends right after drifting (no tool call), that turn gets no reminder, though the next turn still starts with the instruction.
- Detection is heuristic. English inside code fences and quote blocks is ignored, but long English prose in the body may be judged as drift, as may Chinese thinking mixed with a lot of English prose. Adjust `minChineseRatio` and `minReasoningLength` for sensitivity.
- It governs reasoning only, never the language of the assistant's reply.
- The correction does not read a session-level language preference: if the user explicitly asks for English thinking, the reminder says to follow the user, but the plugin still triggers on detection. Set `remindOnDrift` to `false` to silence it completely.
- A `complete`-form persona section (one that replaces the system prompt) overrides this instruction; the default profile composition has no such section.

## Tuning and disabling

- **Disable only the mid-session correction**: `remindOnDrift: false` (the opening instruction stays).
- **Reduce false positives**: raise `minReasoningLength` to `32` and lower `minChineseRatio` to `0.05` (a higher floor makes reminders rarer).
- **Disable completely**: turn off the **Chinese thinking** row in **Plugins**, or set that row to `disabled: true` in the profile's `cordis.patch.yml`—not the `cordis.patch.yml` inside the plugin directory, which only performs the `insert`.

Once disabled, the prompt section, the reminders, and the detection all stop, and no session state is kept.

## Layout

```
index.js            Host entry: prompt section, language detection, reminder injection
cordis.patch.yml    bundle loader patch
package.json        bundle manifest and engines.dsh
locale/             English and Chinese titles and descriptions
icon.svg            plugin icon
```

## License

[MIT](LICENSE)
