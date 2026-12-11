import { createHash, timingSafeEqual } from 'crypto';

import { Injectable, Logger } from '@nestjs/common';

import { OAuth2Client, type TokenPayload } from 'google-auth-library';
import { isDefined } from 'twenty-shared/utils';

import {
  AuthException,
  AuthExceptionCode,
} from 'src/engine/core-modules/auth/auth.exception';
import { type AuthToken } from 'src/engine/core-modules/auth/dto/auth-token.dto';
import { AuthService } from 'src/engine/core-modules/auth/services/auth.service';
import { RefreshTokenService } from 'src/engine/core-modules/auth/token/services/refresh-token.service';
import { RenewTokenService } from 'src/engine/core-modules/auth/token/services/renew-token.service';
import { TrustedGoogleExchangeException } from 'src/engine/core-modules/auth/trusted-google-exchange/trusted-google-exchange.exception';
import { parseTrustedGoogleExchangeList } from 'src/engine/core-modules/auth/trusted-google-exchange/utils/parse-trusted-google-exchange-list.util';
import { type AccessTokenJwtPayload } from 'src/engine/core-modules/auth/types/access-token-jwt-payload.type';
import { JwtTokenTypeEnum } from 'src/engine/core-modules/auth/types/jwt-token-type.enum';
import { InjectCacheStorage } from 'src/engine/core-modules/cache-storage/decorators/cache-storage.decorator';
import { CacheStorageService } from 'src/engine/core-modules/cache-storage/services/cache-storage.service';
import { CacheStorageNamespace } from 'src/engine/core-modules/cache-storage/types/cache-storage-namespace.enum';
import { WorkspaceDomainsService } from 'src/engine/core-modules/domain/workspace-domains/services/workspace-domains.service';
import { JwtWrapperService } from 'src/engine/core-modules/jwt/services/jwt-wrapper.service';
import { TwentyConfigService } from 'src/engine/core-modules/twenty-config/twenty-config.service';
import { TwoFactorAuthenticationService } from 'src/engine/core-modules/two-factor-authentication/two-factor-authentication.service';
import { UserSessionService } from 'src/engine/core-modules/user-session/services/user-session.service';
import { UserWorkspaceService } from 'src/engine/core-modules/user-workspace/user-workspace.service';
import { UserService } from 'src/engine/core-modules/user/services/user.service';
import { AuthProviderEnum } from 'src/engine/core-modules/workspace/types/workspace.type';
import { type WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';
import { UserRoleService } from 'src/engine/metadata-modules/user-role/user-role.service';

type TokenPairResponse = {
  accessToken: { token: string; expiresAt: string };
  refreshToken: { token: string; expiresAt: string };
};

export type TrustedGoogleExchangeResponse = TokenPairResponse & {
  user: {
    email: string;
    userId: string;
    workspaceId: string;
    userWorkspaceId: string;
    workspaceMemberId: string;
    firstName: string;
    lastName: string;
  };
  roles: { id: string; label: string }[];
};

const USED_ID_TOKEN_KEY_PREFIX = 'trusted-google-exchange:used-id-token:';

const invalidIdToken = () =>
  new TrustedGoogleExchangeException(
    'INVALID_ID_TOKEN',
    401,
    'Invalid Google ID token',
  );

const invalidRefreshToken = () =>
  new TrustedGoogleExchangeException(
    'INVALID_REFRESH_TOKEN',
    401,
    'Invalid refresh token',
  );

const sha256 = (value: string) => createHash('sha256').update(value).digest();

const serializeToken = (token: AuthToken) => ({
  token: token.token,
  expiresAt: new Date(token.expiresAt).toISOString(),
});

// Lets one trusted service (the EDEL Cloudflare Worker) trade a Google ID token
// it obtained from its own Google sign-in for Twenty tokens of that same user.
// See trusted-google-exchange.README.md for the contract and the threat model.
@Injectable()
export class TrustedGoogleExchangeService {
  private readonly logger = new Logger(TrustedGoogleExchangeService.name);
  private readonly oauth2Client = new OAuth2Client();

  constructor(
    private readonly twentyConfigService: TwentyConfigService,
    private readonly authService: AuthService,
    private readonly userService: UserService,
    private readonly userWorkspaceService: UserWorkspaceService,
    private readonly userRoleService: UserRoleService,
    private readonly twoFactorAuthenticationService: TwoFactorAuthenticationService,
    private readonly workspaceDomainsService: WorkspaceDomainsService,
    private readonly jwtWrapperService: JwtWrapperService,
    private readonly refreshTokenService: RefreshTokenService,
    private readonly renewTokenService: RenewTokenService,
    private readonly userSessionService: UserSessionService,
    @InjectCacheStorage(CacheStorageNamespace.EngineLock)
    private readonly cacheStorageService: CacheStorageService,
  ) {}

  async exchange(
    idToken: string,
    nonce: string,
  ): Promise<TrustedGoogleExchangeResponse> {
    const googlePayload = await this.verifyGoogleIdToken(idToken, nonce);

    // Burn the token before resolving the user: a token is single-use even
    // when the exchange ends up rejected.
    const isFirstUse = await this.cacheStorageService.setIfAbsent(
      `${USED_ID_TOKEN_KEY_PREFIX}${sha256(idToken).toString('hex')}`,
      true,
      Math.max(googlePayload.exp * 1000 - Date.now(), 1000),
    );

    if (!isFirstUse) {
      throw new TrustedGoogleExchangeException(
        'ID_TOKEN_ALREADY_USED',
        401,
        'Google ID token already used',
      );
    }

    const workspace = await this.getDefaultWorkspaceOrThrow();
    const user = await this.userService.findUserByEmail(
      (googlePayload.email as string).toLowerCase(),
    );
    const userWorkspace = isDefined(user)
      ? await this.userWorkspaceService.getUserWorkspaceForUser({
          userId: user.id,
          workspaceId: workspace.id,
        })
      : null;

    // Same answer for "no such user" and "not in this workspace": no user
    // enumeration. This endpoint never creates users.
    if (!isDefined(user) || !isDefined(userWorkspace)) {
      throw new TrustedGoogleExchangeException(
        'USER_NOT_WORKSPACE_MEMBER',
        403,
        'User is not a member of this workspace',
      );
    }

    await this.assertRegularSignInAllowed(
      user.isEmailVerified,
      workspace,
      userWorkspace.twoFactorAuthenticationMethods,
    );

    const { tokens } = await this.authService.verify(
      user.email,
      workspace.id,
      AuthProviderEnum.Google,
    );

    const accessTokenPayload =
      this.jwtWrapperService.decode<AccessTokenJwtPayload>(
        tokens.accessOrWorkspaceAgnosticToken.token,
        { json: true },
      );

    if (!isDefined(accessTokenPayload?.workspaceMemberId)) {
      throw new TrustedGoogleExchangeException(
        'USER_NOT_WORKSPACE_MEMBER',
        403,
        'User is not a member of this workspace',
      );
    }

    const roles =
      (
        await this.userRoleService.getRolesByUserWorkspaces({
          userWorkspaceIds: [userWorkspace.id],
          workspaceId: workspace.id,
        })
      ).get(userWorkspace.id) ?? [];

    return {
      accessToken: serializeToken(tokens.accessOrWorkspaceAgnosticToken),
      refreshToken: serializeToken(tokens.refreshToken),
      user: {
        email: user.email,
        userId: user.id,
        workspaceId: workspace.id,
        userWorkspaceId: userWorkspace.id,
        workspaceMemberId: accessTokenPayload.workspaceMemberId,
        firstName: user.firstName ?? '',
        lastName: user.lastName ?? '',
      },
      roles: roles.map((role) => ({ id: role.id, label: role.label })),
    };
  }

  async refresh(refreshToken: string): Promise<TokenPairResponse> {
    const workspace = await this.getDefaultWorkspaceOrThrow();

    try {
      const verified =
        await this.refreshTokenService.verifyRefreshToken(refreshToken);

      // Only refresh tokens this endpoint issued: Google provider, access
      // target, default workspace, no impersonation. It must not be usable to
      // rotate browser or impersonation sessions.
      if (
        verified.authProvider !== AuthProviderEnum.Google ||
        verified.targetedTokenType !== JwtTokenTypeEnum.ACCESS ||
        verified.isImpersonating === true ||
        verified.token.workspaceId !== workspace.id
      ) {
        throw invalidRefreshToken();
      }

      const renewed =
        await this.renewTokenService.generateTokensFromRefreshToken(
          refreshToken,
        );

      return {
        accessToken: serializeToken(renewed.accessOrWorkspaceAgnosticToken),
        refreshToken: serializeToken(renewed.refreshToken),
      };
    } catch (error) {
      if (error instanceof TrustedGoogleExchangeException) {
        throw error;
      }

      if (error instanceof AuthException) {
        throw invalidRefreshToken();
      }

      throw error;
    }
  }

  // Idempotent: an unknown, expired or already revoked token is not an error.
  async revoke(refreshToken: string): Promise<void> {
    await this.userSessionService.signOut({ refreshToken });
  }

  private async verifyGoogleIdToken(
    idToken: string,
    nonce: string,
  ): Promise<TokenPayload> {
    const audiences = parseTrustedGoogleExchangeList(
      this.twentyConfigService.get('TRUSTED_GOOGLE_EXCHANGE_AUDIENCES'),
    );
    const hostedDomains = parseTrustedGoogleExchangeList(
      this.twentyConfigService.get('TRUSTED_GOOGLE_EXCHANGE_HOSTED_DOMAINS'),
    );
    // Exact addresses admitted regardless of hosted domain (support staff
    // outside the customer's Google Workspace). Empty by default.
    const allowedEmails = parseTrustedGoogleExchangeList(
      this.twentyConfigService.get('TRUSTED_GOOGLE_EXCHANGE_ALLOWED_EMAILS'),
    );

    let payload: TokenPayload | undefined;

    try {
      // Signature (Google JWKS), issuer, expiry and audience.
      const ticket = await this.oauth2Client.verifyIdToken({
        idToken,
        audience: audiences,
      });

      payload = ticket.getPayload();
    } catch (error) {
      this.logger.warn(
        `Google ID token rejected: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw invalidIdToken();
    }

    const expectedNonce = sha256(nonce);
    const presentedNonce = sha256(payload?.nonce ?? '');

    if (
      !isDefined(payload) ||
      !isDefined(payload.email) ||
      payload.email_verified !== true ||
      !(
        (isDefined(payload.hd) &&
          hostedDomains.includes(payload.hd.toLowerCase())) ||
        allowedEmails.includes(payload.email.toLowerCase())
      ) ||
      !isDefined(payload.nonce) ||
      !timingSafeEqual(presentedNonce, expectedNonce)
    ) {
      this.logger.warn('Google ID token rejected: claim checks failed');
      throw invalidIdToken();
    }

    return payload;
  }

  private async getDefaultWorkspaceOrThrow(): Promise<WorkspaceEntity> {
    const workspace =
      await this.workspaceDomainsService.getWorkspaceByOriginOrDefaultWorkspace(
        this.twentyConfigService.get('SERVER_URL'),
      );

    if (!isDefined(workspace)) {
      throw new Error('Trusted Google exchange: default workspace not found');
    }

    return workspace;
  }

  // Same checks the regular sign-in path applies before issuing tokens.
  private async assertRegularSignInAllowed(
    isEmailVerified: boolean,
    workspace: WorkspaceEntity,
    twoFactorAuthenticationMethods: Parameters<
      TwoFactorAuthenticationService['validateTwoFactorAuthenticationRequirement']
    >[1],
  ): Promise<void> {
    try {
      await this.authService.checkIsEmailVerified(isEmailVerified);
      await this.twoFactorAuthenticationService.validateTwoFactorAuthenticationRequirement(
        workspace,
        twoFactorAuthenticationMethods,
      );
    } catch (error) {
      if (!(error instanceof AuthException)) {
        throw error;
      }

      if (error.code === AuthExceptionCode.EMAIL_NOT_VERIFIED) {
        throw new TrustedGoogleExchangeException(
          'EMAIL_NOT_VERIFIED',
          403,
          'Email is not verified in Twenty',
        );
      }

      if (
        error.code ===
          AuthExceptionCode.TWO_FACTOR_AUTHENTICATION_VERIFICATION_REQUIRED ||
        error.code ===
          AuthExceptionCode.TWO_FACTOR_AUTHENTICATION_PROVISION_REQUIRED
      ) {
        // Not bypassed: a user or workspace that requires 2FA cannot sign in
        // through this endpoint.
        throw new TrustedGoogleExchangeException(
          'TWO_FACTOR_AUTHENTICATION_REQUIRED',
          403,
          'Two factor authentication is required for this user',
        );
      }

      throw error;
    }
  }
}
