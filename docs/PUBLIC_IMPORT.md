# Public source import checklist

This checklist governs initial migration into a new public Git history.

## Before writing source to any public Git object

1. Pin an authorized source snapshot. Inventory its files and identify generated assets, source code, dependency manifests, fixtures, scripts, CI, documentation and deployment assets.
2. Allowlist specific paths. Exclude private environment overlays, deployment records, operational handoffs, secrets, dumps, logs, archives and historic commits. Review ordinary documentation as well as explicitly private filenames.
3. Scan all candidate file contents, including lockfiles, for private hosts, IPs, repository names, personal data, credential material and embedded binary/base64 payloads. Use a local secret scanner with redacted output and a private denylist. Automated scanning is a supplement to manual review, not proof of absence.
4. Replace deployment examples with reserved example domains and synthetic fixture values. Remove private operational claims. Validate all links and references.
5. Review dependency licensing, copyright ownership, notices, and the intended project license. Do not assign licenses to third-party material without authority.
6. Verify installation and test environments are self-contained, with no calls to private infrastructure. Test only against explicit disposable fixtures.
7. Re-scan the exact final staged tree before creating public blobs or commits. Once published, deleting a file cannot reliably revoke it.
8. Import a sanitized tree without linking to private Git history. Verify the public tree, then run CI and record the result. Do not treat unrun tests as passing.

## Ongoing synchronization

The public repository is intended to be the upstream for shared functionality. Private deployments should consume reviewed public releases or public commits. Never merge private history into public branches. Keep deployment overlays and credentials outside the public tree.

## Current status

The initial source snapshot has been inventoried, matched against its pinned Git blob hashes, and sanitized in an isolated staging directory. A preliminary dependency-license review is recorded in [DEPENDENCIES.md](DEPENDENCIES.md). Public baseline CI passed; release-artifact notice review remains required. The source license is Apache-2.0, following the initial project proposal. Do not infer production readiness.
