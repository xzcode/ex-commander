# Security policy

EX Commander is a privileged remote-management project. Only connect devices you own or are explicitly authorized to administer.

## Security design requirements

- Explicit user consent for device enrollment, revocable credentials, scoped host grants, and least privilege.
- Command execution must be separately authorized and treated as full shell access with the configured OS user's privileges, not as a directory sandbox.
- Root operation must be a separate, explicit opt-in.
- Keep database and secrets private; require TLS for public deployments and validate SSH host keys.
- Enforce file-root restrictions, bounded uploads, audit records and safe attachment-source validation.
- Never expose actual tokens, SSH credentials, device identifiers, private endpoints or operational logs in issues or commits.

## Reporting

Use the repository's private vulnerability reporting feature if available. Otherwise contact the repository owner privately and arrange a secure channel before sending vulnerability details. Do not open a public issue containing secrets or exploit details.

## Supported versions

No public release has been made yet. Compatibility and security guarantees must be evaluated against an actual released version, not this initial repository documentation.
