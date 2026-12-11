import { type ExecutionContext } from '@nestjs/common';

import {
  AuthException,
  AuthExceptionCode,
} from 'src/engine/core-modules/auth/auth.exception';
import { TrustedGoogleExchangeController } from 'src/engine/core-modules/auth/trusted-google-exchange/trusted-google-exchange.controller';
import { TrustedGoogleExchangeGuard } from 'src/engine/core-modules/auth/trusted-google-exchange/trusted-google-exchange.guard';
import { TrustedGoogleExchangeService } from 'src/engine/core-modules/auth/trusted-google-exchange/trusted-google-exchange.service';
import { JwtTokenTypeEnum } from 'src/engine/core-modules/auth/types/jwt-token-type.enum';
import { AuthProviderEnum } from 'src/engine/core-modules/workspace/types/workspace.type';

const mockVerifyIdToken = jest.fn();

jest.mock('google-auth-library', () => ({
  ...jest.requireActual('google-auth-library'),
  OAuth2Client: jest.fn().mockImplementation(() => ({
    verifyIdToken: (...args: unknown[]) => mockVerifyIdToken(...args),
  })),
}));

const SECRET = 'a-service-secret-of-at-least-32-characters';
const WORKSPACE = {
  id: 'workspace-id',
  isTwoFactorAuthenticationEnforced: false,
};
const USER = {
  id: 'user-id',
  email: 'vendedor@edel.com.ar',
  firstName: 'Ana',
  lastName: 'Pérez',
  isEmailVerified: true,
};
const USER_WORKSPACE = {
  id: 'user-workspace-id',
  twoFactorAuthenticationMethods: [],
};
const EXPIRES_AT = new Date('2026-12-10T12:30:00.000Z');
const TOKENS = {
  accessOrWorkspaceAgnosticToken: {
    token: 'access-jwt',
    expiresAt: EXPIRES_AT,
  },
  refreshToken: { token: 'refresh-jwt', expiresAt: EXPIRES_AT },
};

const buildConfig = (overrides: Record<string, unknown> = {}) => {
  const values: Record<string, unknown> = {
    TRUSTED_GOOGLE_EXCHANGE_ENABLED: true,
    TRUSTED_GOOGLE_EXCHANGE_SECRET: SECRET,
    TRUSTED_GOOGLE_EXCHANGE_AUDIENCES: 'client-id.apps.googleusercontent.com',
    TRUSTED_GOOGLE_EXCHANGE_HOSTED_DOMAINS: 'edel.com.ar, Otro.com',
    IS_MULTIWORKSPACE_ENABLED: false,
    SERVER_URL: 'https://crm.example.com',
    ...overrides,
  };

  return { get: jest.fn((key: string) => values[key]) };
};

const contextWithAuthorization = (authorization?: string) =>
  ({
    switchToHttp: () => ({
      getRequest: () => ({ headers: { authorization } }),
    }),
  }) as unknown as ExecutionContext;

const googlePayload = (overrides: Record<string, unknown> = {}) => ({
  email: 'Vendedor@edel.com.ar',
  email_verified: true,
  hd: 'edel.com.ar',
  nonce: 'the-nonce',
  exp: Math.floor(Date.now() / 1000) + 3600,
  ...overrides,
});

const buildService = (configOverrides: Record<string, unknown> = {}) => {
  const deps = {
    config: buildConfig(configOverrides),
    authService: {
      verify: jest.fn().mockResolvedValue({ tokens: TOKENS }),
      checkIsEmailVerified: jest.fn().mockResolvedValue(undefined),
    },
    userService: { findUserByEmail: jest.fn().mockResolvedValue(USER) },
    userWorkspaceService: {
      getUserWorkspaceForUser: jest.fn().mockResolvedValue(USER_WORKSPACE),
    },
    userRoleService: {
      getRolesByUserWorkspaces: jest
        .fn()
        .mockResolvedValue(
          new Map([
            [USER_WORKSPACE.id, [{ id: 'role-id', label: 'Vendedor' }]],
          ]),
        ),
    },
    twoFactorAuthenticationService: {
      validateTwoFactorAuthenticationRequirement: jest
        .fn()
        .mockResolvedValue(undefined),
    },
    workspaceDomainsService: {
      getWorkspaceByOriginOrDefaultWorkspace: jest
        .fn()
        .mockResolvedValue(WORKSPACE),
    },
    jwtWrapperService: {
      decode: jest.fn().mockReturnValue({
        workspaceMemberId: 'workspace-member-id',
        userWorkspaceId: USER_WORKSPACE.id,
      }),
    },
    refreshTokenService: {
      verifyRefreshToken: jest.fn().mockResolvedValue({
        authProvider: AuthProviderEnum.Google,
        targetedTokenType: JwtTokenTypeEnum.ACCESS,
        isImpersonating: undefined,
        token: { id: 'app-token-id', workspaceId: WORKSPACE.id },
      }),
    },
    renewTokenService: {
      generateTokensFromRefreshToken: jest.fn().mockResolvedValue(TOKENS),
    },
    userSessionService: {
      signOut: jest.fn().mockResolvedValue(undefined),
      issueSessionForTokenPair: jest.fn(),
    },
    cacheStorageService: { setIfAbsent: jest.fn().mockResolvedValue(true) },
  };

  const service = new TrustedGoogleExchangeService(
    deps.config as never,
    deps.authService as never,
    deps.userService as never,
    deps.userWorkspaceService as never,
    deps.userRoleService as never,
    deps.twoFactorAuthenticationService as never,
    deps.workspaceDomainsService as never,
    deps.jwtWrapperService as never,
    deps.refreshTokenService as never,
    deps.renewTokenService as never,
    deps.userSessionService as never,
    deps.cacheStorageService as never,
  );

  return { service, deps };
};

describe('TrustedGoogleExchangeGuard', () => {
  const activate = (config: Record<string, unknown>, authorization?: string) =>
    new TrustedGoogleExchangeGuard(buildConfig(config) as never).canActivate(
      contextWithAuthorization(authorization),
    );

  it('answers 404 when the feature is disabled, even with the right secret', () => {
    expect(() =>
      activate({ TRUSTED_GOOGLE_EXCHANGE_ENABLED: false }, `Bearer ${SECRET}`),
    ).toThrow(expect.objectContaining({ code: 'NOT_FOUND', status: 404 }));
  });

  it.each<[string, Record<string, unknown>]>([
    ['a short secret', { TRUSTED_GOOGLE_EXCHANGE_SECRET: 'short' }],
    ['a missing secret', { TRUSTED_GOOGLE_EXCHANGE_SECRET: undefined }],
    ['no audiences', { TRUSTED_GOOGLE_EXCHANGE_AUDIENCES: ' , ' }],
    ['no hosted domains', { TRUSTED_GOOGLE_EXCHANGE_HOSTED_DOMAINS: '' }],
    ['multi-workspace mode', { IS_MULTIWORKSPACE_ENABLED: true }],
  ])('fails closed with 404 when enabled with %s', (_label, config) => {
    const presented =
      typeof config.TRUSTED_GOOGLE_EXCHANGE_SECRET === 'string'
        ? config.TRUSTED_GOOGLE_EXCHANGE_SECRET
        : SECRET;

    expect(() => activate(config, `Bearer ${presented}`)).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND', status: 404 }),
    );
  });

  it.each([
    ['missing', undefined],
    ['wrong', 'Bearer not-the-secret-not-the-secret-not-the-secret'],
    ['a prefix of the secret', `Bearer ${SECRET.slice(0, -1)}`],
    ['not a Bearer', SECRET],
    ['empty', 'Bearer '],
  ])('answers 401 when the service credential is %s', (_label, header) => {
    expect(() => activate({}, header)).toThrow(
      expect.objectContaining({
        code: 'INVALID_SERVICE_CREDENTIAL',
        status: 401,
      }),
    );
  });

  it('passes with the right secret', () => {
    expect(activate({}, `Bearer ${SECRET}`)).toBe(true);
  });
});

describe('TrustedGoogleExchangeService', () => {
  beforeEach(() => {
    mockVerifyIdToken.mockReset();
    mockVerifyIdToken.mockResolvedValue({ getPayload: () => googlePayload() });
  });

  describe('exchange', () => {
    it('issues tokens for a workspace member without creating a session', async () => {
      const { service, deps } = buildService();

      const result = await service.exchange('google-id-token', 'the-nonce');

      expect(result).toEqual({
        accessToken: {
          token: 'access-jwt',
          expiresAt: EXPIRES_AT.toISOString(),
        },
        refreshToken: {
          token: 'refresh-jwt',
          expiresAt: EXPIRES_AT.toISOString(),
        },
        user: {
          email: USER.email,
          userId: USER.id,
          workspaceId: WORKSPACE.id,
          userWorkspaceId: USER_WORKSPACE.id,
          workspaceMemberId: 'workspace-member-id',
          firstName: 'Ana',
          lastName: 'Pérez',
        },
        roles: [{ id: 'role-id', label: 'Vendedor' }],
      });
      expect(mockVerifyIdToken).toHaveBeenCalledWith({
        idToken: 'google-id-token',
        audience: ['client-id.apps.googleusercontent.com'],
      });
      expect(deps.userService.findUserByEmail).toHaveBeenCalledWith(
        'vendedor@edel.com.ar',
      );
      expect(deps.authService.verify).toHaveBeenCalledWith(
        USER.email,
        WORKSPACE.id,
        AuthProviderEnum.Google,
      );
      expect(
        deps.userSessionService.issueSessionForTokenPair,
      ).not.toHaveBeenCalled();
    });

    it('rejects a token Google does not validate (signature, expiry or foreign audience)', async () => {
      mockVerifyIdToken.mockRejectedValue(new Error('Wrong recipient'));
      const { service, deps } = buildService();

      await expect(service.exchange('t', 'the-nonce')).rejects.toMatchObject({
        code: 'INVALID_ID_TOKEN',
        status: 401,
      });
      expect(deps.cacheStorageService.setIfAbsent).not.toHaveBeenCalled();
      expect(deps.authService.verify).not.toHaveBeenCalled();
    });

    it.each([
      ['a foreign hosted domain', { hd: 'gmail.com' }],
      ['no hosted domain (consumer account)', { hd: undefined }],
      ['an unverified email', { email_verified: false }],
      ['no email', { email: undefined }],
      ['a different nonce', { nonce: 'another-nonce' }],
      ['no nonce', { nonce: undefined }],
    ])('rejects an ID token with %s', async (_label, overrides) => {
      mockVerifyIdToken.mockResolvedValue({
        getPayload: () => googlePayload(overrides),
      });
      const { service, deps } = buildService();

      await expect(service.exchange('t', 'the-nonce')).rejects.toMatchObject({
        code: 'INVALID_ID_TOKEN',
        status: 401,
      });
      expect(deps.authService.verify).not.toHaveBeenCalled();
    });

    it('accepts the hosted domain case-insensitively', async () => {
      mockVerifyIdToken.mockResolvedValue({
        getPayload: () => googlePayload({ hd: 'OTRO.com' }),
      });
      const { service } = buildService();

      await expect(service.exchange('t', 'the-nonce')).resolves.toBeDefined();
    });

    it('accepts an allow-listed address without a hosted domain, case-insensitively', async () => {
      mockVerifyIdToken.mockResolvedValue({
        getPayload: () =>
          googlePayload({ email: 'Soporte@Gmail.com', hd: undefined }),
      });
      const { service } = buildService({
        TRUSTED_GOOGLE_EXCHANGE_ALLOWED_EMAILS: 'otra@x.com, soporte@gmail.com',
      });

      await expect(service.exchange('t', 'the-nonce')).resolves.toBeDefined();
    });

    it.each([
      [
        'another consumer address',
        { email: 'intruso@gmail.com', hd: undefined },
      ],
      [
        'an address that only shares a prefix or suffix',
        { email: 'xsoporte@gmail.com', hd: undefined },
      ],
      [
        'an allow-listed address whose email is not verified',
        { email: 'soporte@gmail.com', hd: undefined, email_verified: false },
      ],
    ])('rejects %s when an allow-list is set', async (_label, overrides) => {
      mockVerifyIdToken.mockResolvedValue({
        getPayload: () => googlePayload(overrides),
      });
      const { service, deps } = buildService({
        TRUSTED_GOOGLE_EXCHANGE_ALLOWED_EMAILS: 'soporte@gmail.com',
      });

      await expect(service.exchange('t', 'the-nonce')).rejects.toMatchObject({
        code: 'INVALID_ID_TOKEN',
        status: 401,
      });
      expect(deps.authService.verify).not.toHaveBeenCalled();
    });

    it('rejects an ID token presented twice', async () => {
      const { service, deps } = buildService();

      deps.cacheStorageService.setIfAbsent.mockResolvedValue(false);

      await expect(service.exchange('t', 'the-nonce')).rejects.toMatchObject({
        code: 'ID_TOKEN_ALREADY_USED',
        status: 401,
      });
      expect(deps.authService.verify).not.toHaveBeenCalled();
    });

    it('keys single use on the token itself with a TTL bounded by its expiry', async () => {
      const { service, deps } = buildService();

      await service.exchange('token-a', 'the-nonce');
      await service.exchange('token-b', 'the-nonce');

      const [[keyA, , ttl], [keyB]] =
        deps.cacheStorageService.setIfAbsent.mock.calls;

      expect(keyA).not.toEqual(keyB);
      expect(keyA).not.toContain('token-a');
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(3600 * 1000);
    });

    it('answers the same 403 for an unknown user and for a non-member, and burns the token', async () => {
      const unknown = buildService();

      unknown.deps.userService.findUserByEmail.mockResolvedValue(null);
      const nonMember = buildService();

      nonMember.deps.userWorkspaceService.getUserWorkspaceForUser.mockResolvedValue(
        null,
      );

      for (const { service, deps } of [unknown, nonMember]) {
        await expect(service.exchange('t', 'the-nonce')).rejects.toMatchObject({
          code: 'USER_NOT_WORKSPACE_MEMBER',
          status: 403,
        });
        expect(deps.cacheStorageService.setIfAbsent).toHaveBeenCalledTimes(1);
        expect(deps.authService.verify).not.toHaveBeenCalled();
      }
    });

    it('does not bypass two factor authentication', async () => {
      const { service, deps } = buildService();

      deps.twoFactorAuthenticationService.validateTwoFactorAuthenticationRequirement.mockRejectedValue(
        new AuthException(
          'Two factor authentication verification required',
          AuthExceptionCode.TWO_FACTOR_AUTHENTICATION_VERIFICATION_REQUIRED,
        ),
      );

      await expect(service.exchange('t', 'the-nonce')).rejects.toMatchObject({
        code: 'TWO_FACTOR_AUTHENTICATION_REQUIRED',
        status: 403,
      });
      expect(deps.authService.verify).not.toHaveBeenCalled();
    });

    it('rejects a user whose email is not verified in Twenty', async () => {
      const { service, deps } = buildService();

      deps.authService.checkIsEmailVerified.mockRejectedValue(
        new AuthException(
          'Email is not verified',
          AuthExceptionCode.EMAIL_NOT_VERIFIED,
        ),
      );

      await expect(service.exchange('t', 'the-nonce')).rejects.toMatchObject({
        code: 'EMAIL_NOT_VERIFIED',
        status: 403,
      });
    });

    it('returns no roles when the user workspace has none', async () => {
      const { service, deps } = buildService();

      deps.userRoleService.getRolesByUserWorkspaces.mockResolvedValue(
        new Map(),
      );

      await expect(service.exchange('t', 'the-nonce')).resolves.toMatchObject({
        roles: [],
      });
    });
  });

  describe('refresh', () => {
    it('rotates a refresh token issued by this endpoint', async () => {
      const { service, deps } = buildService();

      await expect(service.refresh('refresh-jwt')).resolves.toEqual({
        accessToken: {
          token: 'access-jwt',
          expiresAt: EXPIRES_AT.toISOString(),
        },
        refreshToken: {
          token: 'refresh-jwt',
          expiresAt: EXPIRES_AT.toISOString(),
        },
      });
      expect(
        deps.renewTokenService.generateTokensFromRefreshToken,
      ).toHaveBeenCalledWith('refresh-jwt');
    });

    it.each([
      ['a password session', { authProvider: AuthProviderEnum.Password }],
      ['an impersonation session', { isImpersonating: true }],
      [
        'a workspace-agnostic token',
        { targetedTokenType: JwtTokenTypeEnum.WORKSPACE_AGNOSTIC },
      ],
      ['a legacy token without target type', { targetedTokenType: undefined }],
      ['another workspace', { token: { id: 'x', workspaceId: 'other' } }],
    ])(
      'refuses to rotate the refresh token of %s',
      async (_label, overrides) => {
        const { service, deps } = buildService();

        deps.refreshTokenService.verifyRefreshToken.mockResolvedValue({
          authProvider: AuthProviderEnum.Google,
          targetedTokenType: JwtTokenTypeEnum.ACCESS,
          token: { id: 'app-token-id', workspaceId: WORKSPACE.id },
          ...overrides,
        });

        await expect(service.refresh('refresh-jwt')).rejects.toMatchObject({
          code: 'INVALID_REFRESH_TOKEN',
          status: 401,
        });
        expect(
          deps.renewTokenService.generateTokensFromRefreshToken,
        ).not.toHaveBeenCalled();
      },
    );

    it('answers 401 for an invalid, expired or revoked refresh token', async () => {
      const { service, deps } = buildService();

      deps.refreshTokenService.verifyRefreshToken.mockRejectedValue(
        new AuthException(
          'This refresh token has been revoked.',
          AuthExceptionCode.FORBIDDEN_EXCEPTION,
        ),
      );

      await expect(service.refresh('refresh-jwt')).rejects.toMatchObject({
        code: 'INVALID_REFRESH_TOKEN',
        status: 401,
      });
    });

    it('does not mask unexpected failures as an invalid token', async () => {
      const { service, deps } = buildService();

      deps.refreshTokenService.verifyRefreshToken.mockRejectedValue(
        new Error('database is down'),
      );

      await expect(service.refresh('refresh-jwt')).rejects.toThrow(
        'database is down',
      );
    });
  });

  describe('revoke', () => {
    it('revokes only the presented refresh token', async () => {
      const { service, deps } = buildService();

      await service.revoke('refresh-jwt');

      expect(deps.userSessionService.signOut).toHaveBeenCalledWith({
        refreshToken: 'refresh-jwt',
      });
    });
  });
});

describe('TrustedGoogleExchangeController', () => {
  const service = {
    exchange: jest.fn().mockResolvedValue('exchanged'),
    refresh: jest.fn().mockResolvedValue('refreshed'),
    revoke: jest.fn().mockResolvedValue(undefined),
  };
  const controller = new TrustedGoogleExchangeController(service as never);

  it('forwards valid bodies', async () => {
    await expect(
      controller.exchange({ idToken: 'id', nonce: 'n' }),
    ).resolves.toBe('exchanged');
    await expect(controller.refresh({ refreshToken: 'r' })).resolves.toBe(
      'refreshed',
    );
    await expect(
      controller.revoke({ refreshToken: 'r' }),
    ).resolves.toBeUndefined();
    expect(service.exchange).toHaveBeenCalledWith('id', 'n');
  });

  it.each([
    ['a missing body', undefined],
    ['a non-object body', 'idToken'],
    ['a missing nonce', { idToken: 'id' }],
    ['an empty idToken', { idToken: '', nonce: 'n' }],
    ['a non-string idToken', { idToken: 42, nonce: 'n' }],
    ['an oversized idToken', { idToken: 'x'.repeat(8193), nonce: 'n' }],
  ])('answers 400 for %s', async (_label, body) => {
    await expect(controller.exchange(body)).rejects.toMatchObject({
      code: 'INVALID_BODY',
      status: 400,
    });
  });
});
