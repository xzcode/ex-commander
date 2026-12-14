# EX Commander identity and localization

Public name: EX Commander. Repository and new artifact slug: ex-commander.
The central [EX Brand](https://github.com/xzcode/ex-brand) repository governs visual identity. No approved EX Commander icon was present in its inspected tree; the console uses a text product title until an approved pinned asset exists. Do not create a local replacement logo.

Compatibility boundary: retain MCP server identity strings, npm workspace IDs, RCM_* environment variables, agent script paths, persisted data paths, Compose project/service identifiers, service ownership markers and SSH public-key comments. These are not product display names.

The main web console supports browser-language detection, English, and Simplified Chinese, with persisted overrides. Initial English coverage includes login, navigation, overview, task, audit, settings, profile and OAuth consent and shared grant picker. Feature-specific pages, CLI and the standalone pairing page still require translation; the English shell discloses this on those pages. Full localization is part of the ongoing web UX milestone. No machine-generated translation changes permission or protocol values.

Project-owned source uses Apache-2.0; dependencies and brand assets retain their own license terms. Distribution notice assembly and review remain necessary.
