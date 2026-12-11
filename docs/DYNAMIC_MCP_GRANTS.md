# Dynamic all-server MCP authorization

## Purpose and scope

This feature adds an explicit, optional **dynamic all servers** authorization policy to Remote Commander for administrator-owned personal MCP tokens and administrator-approved OAuth consents. Existing fixed-host grants and the existing **bulk select all current hosts** preset continue to work without modification.

Dynamic grants are a capability mask (`read`, `write`, `exec`) stored in the token, not a list of host IDs. When an authorized administrator adds a new server, the same token can access it immediately without reissuing credentials, subject to normal host state and capability enforcement.

## User experience

- **MCP 接入与授权 → 创建个人访问令牌**: select **动态全部服务器（含未来新增）**, choose capabilities, confirm the future-host scope, and generate the token. The token is shown once and can be revoked.
- The original **指定服务器 / 静态全部** mode remains the default. Existing tokens remain snapshots and never gain access to future hosts.
- OAuth consent similarly offers dynamic mode for a logged-in Web administrator only. It can grant only capabilities explicitly requested by the OAuth client, and the decision must be confirmed.
- Dynamic grants are visible in the token listing and distinct from fixed-host counts.
- A dynamic token remains bound to its account and existing expiration (1–90 days for personal tokens, 1 hour access / 7 days refresh under OAuth), and is subject to normal account disable, token revocation and OAuth client revocation.

## Security contract

1. **Explicit opt-in only**. The API requires `authorizationMode: "dynamic_all"` and a nonempty unique `dynamicCapabilities` array. The default when mode is omitted is `snapshot`.
2. **Admin-controlled only**. Creating dynamic tokens or approving dynamic OAuth scopes requires a live Web administrator. Dynamic permissions are applied only to MCP principals whose *current* role remains admin; role changes and user revocation prevent accidental privilege persistence.
3. **No implicit exec**. The client must explicitly request the `exec` capability. Even then, the target host must have `allowExec=true` and be `enabled=true`; terminal commands use the operating system account and are not sandboxed by file roots.
4. **No disabled-host access**. Every host-specific tool checks the current host record and requires it to be enabled. The `list_hosts` tool only enumerates enabled hosts.
5. **OAuth scope bounding**. Dynamic OAuth capabilities must be a subset of the client's requested scopes; both authorization-code exchange and refresh preserve the approved mask. Unknown or malformed persisted scopes fail closed.
6. **No combined scope confusion**. Dynamic tokens carry an empty `grants` array and dynamic capabilities. Mixing fixed and dynamic grants is rejected.
7. **No implicit migration**. Existing bearer tokens, stored grants, and OAuth refresh tokens without a dynamic mode continue using fixed host IDs. A previously issued token cannot be converted in place; a new one must be generated and the old one revoked if no longer needed.
8. **Audit and credentials**. Standard audit metadata still applies, and generated token secrets are never written to audit records. A dynamic scope does not expose SSH private keys or grant extra operating-system permissions.

## API contract

### Personal token

```json
POST /api/tokens
{
  "name": "My trusted MCP client",
  "days": 30,
  "authorizationMode": "dynamic_all",
  "dynamicCapabilities": ["read", "write"]
}
```

Only a logged-in Web administrator with the CSRF token can call this endpoint. The response includes a one-time token. The `GET /api/tokens` list includes `authorizationMode` and `dynamicCapabilities`, never the raw token.

### OAuth consent

```json
POST /api/oauth/requests/:id/approve
{
  "authorizationMode": "dynamic_all",
  "dynamicCapabilities": ["read"]
}
```

OAuth approval requires a matching pending request, the Web administrator session, a valid CSRF token, and capabilities limited to the OAuth requested scopes. Refresh tokens preserve the policy.

### Legacy/static mode

```json
{
  "name": "Pinned server token",
  "days": 30,
  "grants": [{"hostId": "host-01", "capabilities": ["read"]}]
}
```

Omitting `authorizationMode` is backwards compatible with the existing API. Static mode remains the default.

## Testing and release

Run the existing CI with isolated MongoDB 8 and OpenSSH fixtures. Tests cover creation, host added *after* token issuance, live host enable/disable, `allowExec`, no fixed/dynamic mixing, token revocation, OAuth requested-scope confinement and refresh, and admin confirmation UI. Build/test success does not imply a production deployment; verify the actual deployment independently.
