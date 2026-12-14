# Dependency review

The lockfile is the source of truth for npm dependency versions. A preliminary review found primarily MIT, Apache-2.0, BSD, ISC, BlueOak-1.0.0, Unlicense and an MPL-2.0 OR Apache-2.0 choice. The npm metadata for ssh2 1.17.0, buildcheck 0.0.7 and cpu-features 0.0.10 lacks a license field; the corresponding upstream GitHub version tags include MIT-form LICENSE files.

- https://github.com/mscdex/ssh2/blob/v1.17.0/LICENSE
- https://github.com/mscdex/buildcheck/blob/v0.0.7/LICENSE
- https://github.com/mscdex/cpu-features/blob/v0.0.10/LICENSE

This is a preliminary metadata and missing-field review, not a complete legal audit or redistributable container notice bundle. Keep upstream licenses and notices intact; review optional native components, bundled frontend dependencies, base images (including MongoDB distribution terms), and all shipped artifacts before release. No dependency source or runtime secret is copied into this source snapshot.

## Installed dependency notices

After npm ci, run npm run notices for reports/third-party-notices.txt. The normal production build generates apps/web/dist/THIRD_PARTY_NOTICES.txt, included in the web distribution and container build. It records installed package/version/license declarations, copies available top-level upstream license and notice text, and lists packages lacking such text for further review. The output may include development dependencies and does not certify redistribution compliance. Platform-specific optional packages, missing notice files, separately licensed bundled subcomponents, and base image/database distribution terms need review before release.
