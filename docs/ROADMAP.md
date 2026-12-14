# Roadmap / 开发路线图

Status: M0 and M1 software regression verified by public CI; M2 deployment implementation awaiting regression verification. Milestones describe planned work, not completed public features.

| Milestone | Scope | Status |
|---|---|---|
| M0 | Independent public history, source inventory, redaction and license review | Complete |
| M1 | EX branding, bilingual docs, license and attribution | Software CI passed — approved icon and release notice review remain open |
| M2 | Portable Docker Compose deployment, container images and guides | Implemented; CI and tagged image publication pending |
| M3 | Linux/macOS/Windows agent installation and lifecycle | Planned |
| M4 | Web UX, themes and localization | Planned |
| M5 | MCP transport and client compatibility | Planned |
| M6 | Authorization, auditing, approvals and security hardening | Planned |
| M7 | Large file transfers and remote task reliability | Planned |
| M8 | Host health and task visibility | Planned |
| M9 | CI, packaging, reproducible release artifacts | Planned |
| M10 | Public v1.0.0 | Planned |
| M11 | EX Pilot integration | Planned |
| M12 | Multi-controller architecture and HA evaluation | Planned |

M0 baseline: [public verification run](https://github.com/xzcode/ex-commander/actions/runs/48706453613) passed type-check, build, installer fixtures, unit/integration, browser and backup/restore verification. No production deployment or physical Windows/macOS device validation is implied.

M1 regression: [public verification run](https://github.com/xzcode/ex-commander/actions/runs/49238873400) passed. Full feature-page localization belongs to M4; approved icon and release notice completeness remain outstanding.

M2 local checks: shell syntax, isolated mocked install/upgrade/collision/recovery fixtures, and actual Compose configuration parsing for source and image + TLS modes passed. No deployment or registry publication was performed.

## M0 acceptance gates

- Import only individually reviewed source and generic tests from an approved snapshot; never import private Git history.
- Exclude environment-specific deployment assets, private URLs, credentials, logs and operations records. Rewrite documentation to use reserved example domains.
- Check the source, tests, lockfiles, installation scripts and CI for private data and unsafe defaults. Review dependencies and applicable license obligations.
- Confirm project licensing and attribution before the public source release.
- Verify that clean checkout builds, tests run in isolated fixtures, and self-hosted installation does not depend on private infrastructure.
- Do not modify the existing private project or deploy onto an existing production system as part of this import.

## Non-goals

No arbitrary device access, no hidden enrollment, no automatic elevation, no hosted-service dependency, no fabricated compatibility or test claims.
