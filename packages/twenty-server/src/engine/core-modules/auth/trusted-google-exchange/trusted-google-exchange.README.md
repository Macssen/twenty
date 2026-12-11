# Trusted Google ID token exchange (EDEL fork)

EDEL's own frontend is a Cloudflare Worker (`edel-app`). The Worker runs the Google sign-in itself (internal OAuth app
of EDEL's Google Workspace) and then needs Twenty tokens **for that same user**, so every request it proxies carries
the user's role, zone scope and authorship. A shared API key cannot do that: the zone scope fails closed for API keys.

This module adds that exchange. It is the only path that mints user tokens without the user's Twenty session.

## Contract

All routes require `Authorization: Bearer <TRUSTED_GOOGLE_EXCHANGE_SECRET>`. Errors are
`{ "error": { "code", "message" } }`.

| Route | Body | Success |
| --- | --- | --- |
| `POST /auth/trusted-google/exchange` | `{ idToken, nonce }` | 200 `{ accessToken, refreshToken, user, roles }` |
| `POST /auth/trusted-google/refresh` | `{ refreshToken }` | 200 `{ accessToken, refreshToken }` |
| `POST /auth/trusted-google/revoke` | `{ refreshToken }` | 204 |

`accessToken` / `refreshToken` are `{ token, expiresAt }` (ISO date). `user` is
`{ email, userId, workspaceId, userWorkspaceId, workspaceMemberId, firstName, lastName }`. `roles` is `[{ id, label }]`.

| Status | Code | When |
| --- | --- | --- |
| 404 | `NOT_FOUND` | Disabled, or enabled but misconfigured (fails closed) |
| 401 | `INVALID_SERVICE_CREDENTIAL` | Missing or wrong Bearer secret |
| 400 | `INVALID_BODY` | Missing, empty, non-string or oversized field |
| 401 | `INVALID_ID_TOKEN` | Signature, issuer, expiry, audience, `hd`, `email_verified` or nonce check failed |
| 401 | `ID_TOKEN_ALREADY_USED` | Same ID token presented twice |
| 403 | `USER_NOT_WORKSPACE_MEMBER` | No such user, or not a member of the workspace (same answer for both) |
| 403 | `EMAIL_NOT_VERIFIED` | Twenty requires a verified email and the user's is not |
| 403 | `TWO_FACTOR_AUTHENTICATION_REQUIRED` | The user or the workspace requires 2FA. Not bypassed |
| 401 | `INVALID_REFRESH_TOKEN` | Invalid, expired, revoked, or not issued by this endpoint |

No `user_session` row and no cookie are created. The endpoint never creates users.

## Configuration (environment only)

| Variable | Meaning |
| --- | --- |
| `TRUSTED_GOOGLE_EXCHANGE_ENABLED` | `true` to expose the routes. Default `false` |
| `TRUSTED_GOOGLE_EXCHANGE_SECRET` | Service secret, 32+ characters |
| `TRUSTED_GOOGLE_EXCHANGE_AUDIENCES` | Comma-separated Google OAuth client IDs accepted as `aud` |
| `TRUSTED_GOOGLE_EXCHANGE_HOSTED_DOMAINS` | Comma-separated Google Workspace domains accepted as `hd` |
| `TRUSTED_GOOGLE_EXCHANGE_ALLOWED_EMAILS` | Optional. Comma-separated exact addresses accepted regardless of `hd` (support accounts outside the customer's Workspace). The user must still exist in the workspace |

All four are `isEnvOnly`: they cannot be set from the admin panel or the database. Enabled with a short secret, no
audiences, no hosted domains, or with `IS_MULTIWORKSPACE_ENABLED`, every route answers 404.

## Threat model

- **The caller is a master key.** The service secret plus a valid ID token of any user of an accepted domain yields that
  user's Twenty tokens. Protect the secret like a signing key, and keep the audience list to the one OAuth client.
- **Twenty verifies the ID token itself** (Google JWKS, audience, hosted domain, verified email, nonce, single use), so a
  leaked secret alone is not enough: the attacker also needs a fresh ID token minted for the accepted client.
- **`hd` is mandatory.** Without it a consumer Google account holding a corporate address would pass `email_verified`.
- **Offboarding is not automatic.** Suspending a user in Google Workspace does not revoke refresh tokens already issued
  here; they live for `REFRESH_TOKEN_EXPIRES_IN`. Remove the user from the Twenty workspace, or have the Worker call
  `/revoke`.
- **`/refresh` only rotates tokens this endpoint issued** (Google provider, access target, default workspace, no
  impersonation), so it cannot be used against browser or impersonation sessions.
- **No rate limiting here.** Enforce it at the Worker or the ingress.
- **Single use depends on Redis.** With the in-memory cache store the check is not atomic. Development only.

## Reapplying on a Twenty upgrade

1. Carry over this folder as is.
2. Re-add the four variables in `twenty-config/config-variables.ts`.
3. In `auth/auth.module.ts`: import `UserRoleModule`, register `TrustedGoogleExchangeController`, and provide
   `TrustedGoogleExchangeService` and `TrustedGoogleExchangeGuard`.
4. Run `npx jest src/engine/core-modules/auth/trusted-google-exchange`. The service leans on `AuthService.verify`,
   `RefreshTokenService.verifyRefreshToken`, `RenewTokenService.generateTokensFromRefreshToken` and
   `UserSessionService.signOut`: if upstream changed any of them, the spec's mocks will not tell you. Read those four.
