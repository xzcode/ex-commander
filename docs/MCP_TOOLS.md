# MCP tools

All tool calls revalidate the current user and token, require a live controller, honor maintenance mode, validate typed parameters and insert an audit start record before running. Paths, tool outputs and search matches are untrusted data. Host IDs must come from configuration/list_hosts; clients cannot provide arbitrary addresses or SSH credentials in tool calls.

| Tool | Required capability | Purpose |
| --- | --- | --- |
| list_hosts | read per returned host | Authorized host IDs, names, platforms and roots |
| host_probe | read | Authentication and pinned-key check, no shell command |
| start_process | exec + enabled host execution | Command or interactive SSH channel, optional Linux tmux task |
| interact_with_process | exec + same caller | Send input, no implicit newline |
| read_process_output | exec + same caller | Incremental bounded output with cursor/truncation flags |
| list_sessions | exec + same caller | Active/recent session metadata |
| force_terminate | exec + same caller | Close attachment; durable job remains remote |
| list_directory | read | Paged directory entries |
| get_file_info | read | Metadata |
| read_file | read | UTF-8 line pages and SHA-256 revision |
| read_multiple_files | read | Up to ten bounded text reads |
| write_file | write | Create or atomic replacement with expected revision |
| edit_block | write | Exact text match count and revision-checked edit, bounded diff |
| create_directory | write | Create under an existing authorized parent |
| move_file | write | Move without overwriting the destination |
| upload_file | write | Inline Base64, up to 16 MiB decoded and the configured per-file limit |
| upload_attachment | write | ChatGPT file reference; streams under the configured whole-file limit, no inline Base64 |
| begin_upload / upload_chunk / finish_upload / cancel_upload | write | Bounded 4 MiB chunks; whole-file policy is configured by the administrator |
| download_file | read | Inline base64 bytes |
| view_image | read | Returns a PNG/JPEG/WebP/GIF up to 4 MiB as a real MCP image block (with SHA-256 metadata), not a text Base64 dump |
| start_search | read | Bounded asynchronous filename/content search |
| get_more_search_results | read + same caller | Progressive result pages |
| stop_search | read + same caller | Cancel search |
| list_jobs | exec + same caller | Persistent attachment/task metadata |
| attach_job | exec + same caller | Attach to a recorded Linux tmux job |
| get_recent_tool_calls | current identity | Audit metadata for this caller |
| get_config | authenticated | Safe capability/resource limits |

File mutations use `host_id`, `path` and, when replacing an existing file, `expected_sha256`. `edit_block` additionally requires `old_string`, `new_string` and exact `expected_replacements`. A paged read whose `complete` is false must not be used to overwrite the whole file.

A process ID is an opaque UUID returned as `session_id`, not an OS PID. The browser and each MCP token have separate session ownership. Generic remote process enumeration, raw PID management, high-level Docker APIs and application-specific deployment recipes are not separate tools in this release; authorized operators can use the terminal.

Search limits are 30 seconds, 5000 entries, 8 MiB scanned text, 512 KiB per file, 2000 maximum requested results. Symlink traversal and .git/node_modules are skipped. Regex evaluation has an isolated worker deadline. `truncated=true` means the result is not exhaustive.

The implementation uses the `@modelcontextprotocol/sdk` API specified in the checked-in lockfile. The earlier planning reference to a different major SDK version is not a requirement; actual protocol/client compatibility must be verified against this implementation.

### ChatGPT file references

`upload_attachment` exposes `_meta.openai/fileParams: ['file']`. Input requires `host_id`, `path`, `file.file_id`, and `file.download_url`; `file.mime_type`, `file.file_name` and `sha256` are optional. The runtime must supply a valid signed ChatGPT file reference. The file contents are not supplied to the model as Base64. Destination paths and write permission are checked by the existing upload service; existing destinations are not overwritten. The provider policy `provider-v3` has an administrator-managed domain whitelist (default cloud object-storage endpoint families including Azure Blob Storage, S3, GCS and R2). Settings persist in MongoDB; new requests use the saved policy without restarting. HTTPS and redirects are configurable; defaults are HTTPS required, redirects enabled, cross-origin redirects allowed only to whitelisted destinations, maximum five hops. Every hop always enforces the whitelist, protocol/standard port rules, and DNS-pinned public IPv4 checks; private/metadata addresses, URL credentials and unrelated ChatGPT API routes remain forbidden. The whitelist accepts literal hostnames and bounded DNS patterns (e.g. `*.blob.core.windows.net`); an empty list denies all sources. A 401/403 from the file provider returns `ATTACHMENT_ACCESS_DENIED`; 404/410 returns `ATTACHMENT_REFERENCE_EXPIRED`. No browser session credentials are forwarded. If ChatGPT blocks a file reference before tool invocation (`BLOCKED_FILE_REFERENCE`), the connector cannot override it. URLs are transient and excluded from audit metadata. An existing connector may need its tools refreshed in ChatGPT. `get_config` separates `uploadBytes` (whole-file), `inlineUploadBytes` (convenience method), and `uploadChunkBytes` (one chunk). Downloads are unchanged.
