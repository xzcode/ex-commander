# ChatGPT OAuth DCR and 365-day personal MCP tokens

## ChatGPT one-step OAuth client registration

Remote Commander supports **OAuth 2.1 Authorization Code + S256 PKCE**, and can register the ChatGPT MCP connector automatically with **Dynamic Client Registration (DCR)**. The public authorization server advertises the URL in the `registration_endpoint` field of `/.well-known/oauth-authorization-server`, but **only when an explicit redirect-domain allowlist is configured**.


For other deployments, explicitly configure:

```yaml
environment:
  OAUTH_REDIRECT_HOSTS: "chatgpt.com"
```

This enables `POST https://mcp.example.com/oauth/register`, returning a public `client_id` and RFC 7591 registration details, without a client secret. Public registration is limited to HTTPS callbacks on the exact `chatgpt.com` host and **only** the documented callback paths:

- `https://chatgpt.com/connector/oauth/{callback_id}`
- `https://chatgpt.com/connector_platform_oauth_redirect`

All other registered hosts, lookalike hostnames, userinfo, hash fragments, unexpected ports or unrecognized ChatGPT callback paths are rejected. DCR uses rate limits and does not grant any server access by itself: the user must subsequently sign in to Remote Commander and explicitly approve requested read/write/exec permissions. The normal Web administrator OAuth client registration remains available as a fallback.

### Create a ChatGPT plugin

1. Open ChatGPT Plugins → add a custom MCP server.
2. Name it (for example, `Remote Commander`) and enter **Server URL**:
   `https://mcp.example.com/mcp`
3. Choose **OAuth** and in advanced registration select **Dynamic Client Registration (DCR)**. Do **not** fill in a client ID or client secret.
4. Confirm the plugin's risk prompt. When ChatGPT requests authorization, sign in to the Remote Commander browser interface.
5. Review the scopes and hosts. Choose static server grants, or administrator-only dynamic-all grants for **trusted** clients, and explicitly consent. Be especially careful with `exec` on a root Agent.

ChatGPT uses its own callback and performs PKCE. You do not need to manually copy a callback URL or register a client ID when choosing DCR. The URL above is the MCP endpoint; it is **not** an OAuth callback URL.

### Discovery / diagnostic endpoints

```bash
curl -fsS https://mcp.example.com/.well-known/oauth-authorization-server
curl -fsS https://mcp.example.com/.well-known/oauth-protected-resource/mcp
```

The authorization-server metadata must include `registration_endpoint` and `code_challenge_methods_supported: ["S256"]`. For a new ChatGPT connection the protected-resource metadata must name `https://mcp.example.com/mcp`; metadata must match the configured public origin.

## Personal MCP Token validity: 365 days

The Web console and backend both support an **integer 1–365 days** for personal MCP Tokens. The **default stays at 30 days**. Existing Tokens preserve their originally issued expiration; the new maximum does not extend them retroactively. Revocation, account permissions, host enable/exec flags, and dynamic-all scope validation stay unchanged.

This 365-day maximum is specific to manually generated **personal** tokens. OAuth still uses **1-hour access tokens** and **7-day rotating refresh tokens**; neither period is increased. Prefer OAuth DCR for ChatGPT, and use long-lived personal tokens only with trusted clients and appropriate device/key protection.

## Security and maintenance

- Dynamic client registration is opt-in via `OAUTH_REDIRECT_HOSTS`. Leave it empty to hide the `registration_endpoint` and refuse public registrations.
- DCR registration is a *client identification* step, **not** authorization. No registration response includes access tokens or SSH credentials.
- The server requires a registered exact redirect URI, S256 PKCE, and the MCP resource identifier before issuing an OAuth token.
- Callback host restrictions do not prove the requester is ChatGPT. The owner's login and consent remain mandatory. For high-assurance client authentication, consider mTLS / CIMD later.
- Adding other redirect hosts should be a deliberate administrative decision, not a wildcard. Existing manually registered clients remain unchanged.
- CI runs discovery, registration, callback rejection and complete authorization-code / token exchange tests against a disposable MongoDB database. The browser test confirms the 365-day field and issued expiry.

## Standard HTTPS endpoint

Use your configured standard HTTPS MCP endpoint, for example **`https://mcp.example.com/mcp`**. An unauthenticated MCP request should return HTTP 401 and a WWW-Authenticate challenge pointing to the matching protected-resource metadata.

To manually inspect metadata:

```bash
curl -i https://mcp.example.com/mcp
curl -fsS https://mcp.example.com/.well-known/oauth-authorization-server
curl -fsS https://mcp.example.com/.well-known/oauth-protected-resource/mcp
```

If the ChatGPT creation UI has cached the old discovery failure, create a **new** custom MCP connection using the new URL (do not reuse the failed draft) and select OAuth/DCR. This server configuration does not create a ChatGPT plugin automatically.
