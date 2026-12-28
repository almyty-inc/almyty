import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { LocalAuthGuard } from './guards/local-auth.guard';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { ThrottlerStorage } from '@nestjs/throttler';

describe('AuthController', () => {
  let controller: AuthController;
  let authService: jest.Mocked<AuthService>;
  let mockResponse: any;

  beforeEach(async () => {
    mockResponse = {
      cookie: jest.fn(),
      clearCookie: jest.fn(),
    };

    const mockAuthService = {
      register: jest.fn(),
      generateTokens: jest.fn(),
      // The route has to go through completeLogin, not generateTokens:
      // that is the method that stamps lastLoginAt and writes the
      // AuditAction.LOGIN row, and calling tokens directly left both
      // undone on every single sign-in.
      completeLogin: jest.fn(),
      refreshToken: jest.fn(),
      logout: jest.fn(),
      createApiKey: jest.fn(),
      getUserApiKeys: jest.fn(),
      revokeApiKey: jest.fn(),
      resetPassword: jest.fn(),
      confirmPasswordReset: jest.fn(),
      changePassword: jest.fn(),
      verifyEmail: jest.fn(),
      requestEmailVerification: jest.fn(),
      requestEmailVerificationByEmail: jest.fn(),
      isOrganizationNameAvailable: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: ThrottlerStorage, useValue: { increment: jest.fn(async () => ({ isBlocked: false })) } },
        {
          provide: AuthService,
          useValue: mockAuthService,
        },
      ],
    })
    .overrideGuard(LocalAuthGuard)
    .useValue({ canActivate: jest.fn(() => true) })
    .overrideGuard(JwtAuthGuard)
    .useValue({ canActivate: jest.fn(() => true) })
    .compile();

    controller = module.get<AuthController>(AuthController);
    authService = module.get(AuthService);
  });

  describe('checkOrganizationName', () => {
    it('should check organization name availability', async () => {
      authService.isOrganizationNameAvailable.mockResolvedValue(true);

      const result = await controller.checkOrganizationName('Available Name');

      expect(result).toEqual({
        success: true,
        data: { available: true },
        message: 'Organization name is available',
      });
    });

    it('should return false for taken name', async () => {
      authService.isOrganizationNameAvailable.mockResolvedValue(false);

      const result = await controller.checkOrganizationName('Taken Name');

      expect(result).toEqual({
        success: true,
        data: { available: false },
        message: 'Organization name is already taken',
      });
    });

    it('should throw error when name is empty', async () => {
      await expect(controller.checkOrganizationName('')).rejects.toThrow('Organization name must be at least 2 characters long');
    });

    it('should throw error when name is too short', async () => {
      await expect(controller.checkOrganizationName('a')).rejects.toThrow('Organization name must be at least 2 characters long');
    });

    it('should throw error when name is only whitespace', async () => {
      await expect(controller.checkOrganizationName('  ')).rejects.toThrow('Organization name must be at least 2 characters long');
    });

    it('should throw error when name is undefined', async () => {
      await expect(controller.checkOrganizationName(undefined)).rejects.toThrow('Organization name must be at least 2 characters long');
    });
  });

  describe('register', () => {
    it('registers without opening a session: login needs a confirmed address', async () => {
      const createUserDto = {
        email: 'test@example.com',
        password: 'password123',
        firstName: 'Test',
        lastName: 'User',
        organizationName: 'Test Organization',
      };

      authService.register.mockResolvedValue({ email: 'test@example.com', verificationRequired: true });

      const mockRequest: any = { cookies: {}, ip: '203.0.113.10' };
      const result = await controller.register(createUserDto, mockResponse, mockRequest);

      expect(result).toEqual({
        success: true,
        data: { email: 'test@example.com', verificationRequired: true },
        message: 'Registration successful',
      });
      // A cookie here worked until it expired, then the same person was
      // refused at sign-in with EMAIL_NOT_VERIFIED: a lockout.
      expect(mockResponse.cookie).not.toHaveBeenCalled();
    });

    it('forwards the CAPTCHA token and client IP to the service', async () => {
      const createUserDto: any = {
        email: 'test@example.com',
        password: 'password123',
        firstName: 'Test',
        lastName: 'User',
        organizationName: 'Test Organization',
        captchaToken: 'tok-123',
      };
      authService.register.mockResolvedValue({ email: 'test@example.com', verificationRequired: true });
      const mockRequest: any = {
        cookies: {},
        ip: '203.0.113.10',
        headers: { 'x-forwarded-for': '198.51.100.7' },
      };

      await controller.register(createUserDto, mockResponse, mockRequest);

      // The DTO (carrying captchaToken) is passed straight through, and the
      // client IP is resolved from X-Forwarded-For for the CAPTCHA remoteip.
      expect(authService.register).toHaveBeenCalledWith(
        expect.objectContaining({ captchaToken: 'tok-123' }),
        expect.objectContaining({ ipAddress: '198.51.100.7' }),
      );
    });

    it('applies a tight per-IP rate limit on the register route (10/hour)', () => {
      // Regression guard: the @Throttle decorator on register() is the
      // primary defense against bulk automated signups. If it's ever
      // removed or loosened past an hour window this test fails.
      // @nestjs/throttler v6 keys metadata by throttler name suffix.
      const readValue = (v: any): number =>
        typeof v === 'function' ? v() : v;
      const ttl = readValue(
        Reflect.getMetadata('THROTTLER:TTLdefault', AuthController.prototype.register),
      );
      const limit = readValue(
        Reflect.getMetadata('THROTTLER:LIMITdefault', AuthController.prototype.register),
      );

      expect(limit).toBe(10);
      expect(ttl).toBe(60 * 60 * 1000); // one hour, in ms
    });
  });

  describe('login', () => {
    it('should login user successfully', async () => {
      const mockRequest = {
        user: { id: 'user-1', email: 'test@example.com' }
      };

      const mockTokens = {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresIn: 86400,
      };

      authService.completeLogin.mockResolvedValue(mockTokens);

      const result = await controller.login(mockRequest, mockResponse);

      expect(authService.completeLogin).toHaveBeenCalledWith(mockRequest.user);
      expect(authService.generateTokens).not.toHaveBeenCalled();

      expect(result).toEqual({
        success: true,
        data: { expiresIn: 86400 },
        message: 'Login successful',
      });
      expect(mockResponse.cookie).toHaveBeenCalledWith(
        'access_token',
        'access-token',
        expect.objectContaining({ httpOnly: true, path: '/' }),
      );
    });

    // Tokens are httpOnly-cookie only in the browser: the login response
    // a page receives must hold nothing a script could lift.
    it('puts no token in the browser login response body', async () => {
      authService.completeLogin.mockResolvedValue({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresIn: 86400,
      });

      const result = await controller.login({ user: { id: 'user-1' } }, mockResponse);

      const body = JSON.stringify(result);
      expect(body).not.toContain('access-token');
      expect(body).not.toContain('refresh-token');
      expect(result.data).not.toHaveProperty('accessToken');
      expect(result.data).not.toHaveProperty('refreshToken');
    });
  });

  describe('token (non-browser login)', () => {
    const tokens = { accessToken: 'access-token', refreshToken: 'refresh-token', expiresIn: 86400 };

    it('returns both tokens in the body and sets no cookie', async () => {
      authService.completeLogin.mockResolvedValue(tokens);

      const result = await controller.token({ user: { id: 'user-1' }, headers: {} });

      expect(result.data).toEqual(tokens);
      expect(mockResponse.cookie).not.toHaveBeenCalled();
    });

    it('refuses a browser page, which sends Origin', async () => {
      await expect(
        controller.token({ user: { id: 'user-1' }, headers: { origin: 'https://app.example.com' } }),
      ).rejects.toThrow(BadRequestException);
      expect(authService.completeLogin).not.toHaveBeenCalled();
    });

    it('is rate limited like the browser login', () => {
      const read = (v: any): number => (typeof v === 'function' ? v() : v);
      expect(read(Reflect.getMetadata('THROTTLER:LIMITdefault', AuthController.prototype.token))).toBe(10);
    });
  });

  describe('resendVerificationByEmail', () => {
    it('calls the service and returns a neutral confirmation', async () => {
      authService.requestEmailVerificationByEmail.mockResolvedValue(undefined as any);

      const result = await controller.resendVerificationByEmail('a@example.com');

      expect(authService.requestEmailVerificationByEmail).toHaveBeenCalledWith('a@example.com');
      expect(result.success).toBe(true);
      expect(result.message).toMatch(/verification link/i);
    });

    it('rejects a missing email', async () => {
      await expect(controller.resendVerificationByEmail('' as any)).rejects.toThrow(BadRequestException);
      expect(authService.requestEmailVerificationByEmail).not.toHaveBeenCalled();
    });
  });

  describe('refresh', () => {
    const cli: any = { headers: {} };

    it('should refresh tokens successfully for a non-browser client', async () => {
      const refreshToken = 'refresh-token';

      const mockTokens = {
        accessToken: 'new-access-token',
        refreshToken: 'new-refresh-token',
        expiresIn: 86400,
      };

      authService.refreshToken.mockResolvedValue(mockTokens);

      const result = await controller.refresh(refreshToken, cli);

      expect(result).toEqual({
        success: true,
        data: mockTokens,
        message: 'Token refreshed successfully',
      });
    });

    it('refuses a browser page', async () => {
      await expect(
        controller.refresh('refresh-token', { headers: { origin: 'https://app.example.com' } } as any),
      ).rejects.toThrow(BadRequestException);
      expect(authService.refreshToken).not.toHaveBeenCalled();
    });

    it('should throw error when refresh token is missing', async () => {
      await expect(controller.refresh('', cli)).rejects.toThrow('Refresh token is required');
    });

    it('should throw error when refresh token is undefined', async () => {
      await expect(controller.refresh(undefined, cli)).rejects.toThrow('Refresh token is required');
    });

    it('should throw error when refresh token is null', async () => {
      await expect(controller.refresh(null, cli)).rejects.toThrow('Refresh token is required');
    });
  });

  describe('logout', () => {
    it('ends the session the cookie belongs to, clears the cookie and returns success', async () => {
      const result = await controller.logout({ cookies: { access_token: 'tok' }, headers: {} } as any, mockResponse);

      expect(result).toEqual({
        success: true,
        data: null,
        message: 'Logged out successfully',
      });
      expect(authService.logout).toHaveBeenCalledWith('tok');
      expect(mockResponse.clearCookie).toHaveBeenCalledWith('access_token', { path: '/' });
    });

    it('ends the session of a bearer token when there is no cookie', async () => {
      await controller.logout({ cookies: {}, headers: { authorization: 'Bearer abc' } } as any, mockResponse);
      expect(authService.logout).toHaveBeenCalledWith('abc');
    });
  });

  describe('getProfile', () => {
    it('should return user profile', async () => {
      const mockUser = {
        id: 'user-1',
        email: 'test@example.com',
        firstName: 'Test',
        lastName: 'User',
        passwordHash: 'hash',
        resetPasswordToken: 'token',
        verificationToken: 'verify',
        organizationMemberships: [{
          id: 'membership-1',
          role: 'owner',
          joinedAt: new Date(),
          organization: {
            id: 'org-1',
            name: 'Test Org',
            slug: 'test-org',
          },
        }],
      } as any;

      const result = await controller.getProfile(mockUser);

      expect(result.success).toBe(true);
      expect(result.message).toBe('Profile retrieved successfully');
      expect(result.data.id).toBe('user-1');
      expect(result.data.email).toBe('test@example.com');
      expect('passwordHash' in result.data).toBe(false);
      expect(result.data.organizationMemberships).toHaveLength(1);
    });

    it('should answer an empty membership list when the relation was not loaded', async () => {
      const mockUser = {
        id: 'user-1',
        email: 'test@example.com',
        firstName: 'Test',
        lastName: 'User',
        passwordHash: 'hash',
        resetPasswordToken: 'token',
        verificationToken: 'verify',
      } as any;

      const result = await controller.getProfile(mockUser);

      expect(result.success).toBe(true);
      expect(result.data.id).toBe('user-1');
      // An empty list, not undefined: the route answers with the rows
      // that grant access, and a user with none has none. Callers read
      // this as "which organizations may I act in", and an absent answer
      // is not a different answer from an empty one.
      expect(result.data.organizationMemberships).toEqual([]);
    });

    it('should return profile with empty memberships array', async () => {
      const mockUser = {
        id: 'user-1',
        email: 'test@example.com',
        firstName: 'Test',
        lastName: 'User',
        passwordHash: 'hash',
        resetPasswordToken: 'token',
        verificationToken: 'verify',
        organizationMemberships: [],
      } as any;

      const result = await controller.getProfile(mockUser);

      expect(result.success).toBe(true);
      expect(result.data.id).toBe('user-1');
      expect(result.data.organizationMemberships).toEqual([]);
    });

    // Settings reads `hasPassword` to choose between "change your password"
    // and "set one": an account made by single sign-on or SCIM has none.
    it('says whether the account has a password, as a plain yes or no', async () => {
      const base = { id: 'user-1', email: 'test@example.com', firstName: 'T', lastName: 'U', passwordHash: 'hash' };

      const sso = await controller.getProfile({ ...base, hasPassword: false } as any);
      expect(sso.data.hasPassword).toBe(false);

      const withPassword = await controller.getProfile({ ...base, hasPassword: true } as any);
      expect(withPassword.data.hasPassword).toBe(true);

      // A row loaded without the column still answers, and answers the default.
      const unloaded = await controller.getProfile(base as any);
      expect(unloaded.data.hasPassword).toBe(true);
    });

    it('says whether the email is verified', async () => {
      const base = { id: 'user-1', email: 'test@example.com', firstName: 'T', lastName: 'U', passwordHash: 'hash' };

      expect((await controller.getProfile({ ...base, isVerified: true } as any)).data.emailVerified).toBe(true);
      expect((await controller.getProfile({ ...base, isVerified: false } as any)).data.emailVerified).toBe(false);
    });
  });

  describe('createApiKey', () => {
    it('should create API key successfully', async () => {
      const mockUser = { id: 'user-1' } as any;
      const createApiKeyDto = {
        name: 'Test API Key',
        scopes: ['read'],
      };

      const mockResult = {
        apiKey: 'api-key-value',
        keyData: {
          id: 'key-1',
          name: 'Test API Key',
          keyPrefix: 'almyty_12',
          keyHash: 'hash',
          userId: 'user-1',
          organizationId: 'org-1',
          isActive: true,
          scopes: ['read'],
          rateLimits: null,
          metadata: {},
          expiresAt: null,
          lastUsedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        } as any,
      };

      authService.createApiKey.mockResolvedValue(mockResult);

      const result = await controller.createApiKey(mockUser, createApiKeyDto);

      expect(result.success).toBe(true);
      expect(result.message).toBe('API key created successfully');
      expect(result.data.apiKey).toBe('api-key-value');
    });

    it("passes the caller's current org and returns the org the key is scoped to", async () => {
      const mockUser = { id: 'user-1', currentOrganizationId: 'org-session' } as any;
      authService.createApiKey.mockResolvedValue({
        apiKey: 'api-key-value',
        keyData: { id: 'key-1', name: 'CLI login', keyPrefix: 'almyty_12', organizationId: 'org-session' } as any,
      });

      const result = await controller.createApiKey(mockUser, { name: 'CLI login' });

      expect(authService.createApiKey).toHaveBeenCalledWith('user-1', { name: 'CLI login' }, 'org-session');
      expect(result.data.keyData.organizationId).toBe('org-session');
    });
  });

  describe('forgotPassword', () => {
    it('should handle forgot password request', async () => {
      authService.resetPassword.mockResolvedValue();

      const result = await controller.forgotPassword('test@example.com');

      expect(result.success).toBe(true);
      expect(result.data).toBeNull();
      expect(result.message).toBe('If a user with this email exists, a password reset link has been sent.');
    });

    it('should throw error when email is missing', async () => {
      await expect(controller.forgotPassword('')).rejects.toThrow('Email is required');
    });

    it('should throw error when email is undefined', async () => {
      await expect(controller.forgotPassword(undefined)).rejects.toThrow('Email is required');
    });

    it('should throw error when email is null', async () => {
      await expect(controller.forgotPassword(null)).rejects.toThrow('Email is required');
    });
  });

  describe('resetPassword', () => {
    it('should reset password successfully', async () => {
      authService.confirmPasswordReset.mockResolvedValue();

      const result = await controller.resetPassword('reset-token', 'newpassword');

      expect(result.success).toBe(true);
      expect(result.data).toBeNull();
      expect(result.message).toBe('Password reset successfully');
    });

    it('should throw error when token is missing', async () => {
      await expect(controller.resetPassword('', 'newpassword')).rejects.toThrow('Token and password are required');
    });

    it('should throw error when password is missing', async () => {
      await expect(controller.resetPassword('reset-token', '')).rejects.toThrow('Token and password are required');
    });

    it('should throw error when both are missing', async () => {
      await expect(controller.resetPassword('', '')).rejects.toThrow('Token and password are required');
    });

    it('should throw error when token is undefined', async () => {
      await expect(controller.resetPassword(undefined, 'newpassword')).rejects.toThrow('Token and password are required');
    });

    it('should throw error when password is undefined', async () => {
      await expect(controller.resetPassword('reset-token', undefined)).rejects.toThrow('Token and password are required');
    });
  });

  describe('changePassword', () => {
    it('should change password successfully and delegate to the service', async () => {
      const mockUser = { id: 'user-1' } as any;

      authService.changePassword.mockResolvedValue();

      const result = await controller.changePassword(mockUser, {
        currentPassword: 'oldpass',
        newPassword: 'newpassword123',
      });

      expect(authService.changePassword).toHaveBeenCalledWith('user-1', 'oldpass', 'newpassword123');
      expect(result.success).toBe(true);
      expect(result.data).toBeNull();
      expect(result.message).toBe('Password changed successfully');
    });

    it('should propagate the service error when the current password is wrong', async () => {
      const mockUser = { id: 'user-1' } as any;
      authService.changePassword.mockRejectedValue(
        new BadRequestException('Current password is incorrect'),
      );

      await expect(
        controller.changePassword(mockUser, {
          currentPassword: 'wrongpass',
          newPassword: 'newpassword123',
        }),
      ).rejects.toThrow('Current password is incorrect');
    });
  });

  describe('verifyEmail', () => {
    it('should verify email successfully, passing on the example the sign-up link chose', async () => {
      authService.verifyEmail.mockResolvedValue({ template: 'ask-me-first', settings: 'travelMinutes:60' });

      const result = await controller.verifyEmail('verify-token');

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ template: 'ask-me-first', settings: 'travelMinutes:60' });
      expect(result.message).toBe('Email verified successfully');
    });

    it('the link variant answers the same way', async () => {
      authService.verifyEmail.mockResolvedValue({ template: null, settings: null });
      const result = await controller.verifyEmailLink('verify-token');
      expect(result.data).toEqual({ template: null, settings: null });
    });

    it('should throw error when token is missing', async () => {
      await expect(controller.verifyEmail('')).rejects.toThrow('Verification token is required');
    });

    it('should throw error when token is undefined', async () => {
      await expect(controller.verifyEmail(undefined)).rejects.toThrow('Verification token is required');
    });

    it('should throw error when token is null', async () => {
      await expect(controller.verifyEmail(null)).rejects.toThrow('Verification token is required');
    });
  });

  describe('getApiKeys', () => {
    it('should return user API keys', async () => {
      const mockUser = { id: 'user-1' } as any;
      const mockApiKeys = [
        {
          id: 'key-1',
          name: 'Test Key 1',
          keyPrefix: 'almyty_12',
          isActive: true,
          createdAt: new Date(),
          lastUsedAt: null,
          expiresAt: undefined,
          scopes: undefined,
        },
        {
          id: 'key-2',
          name: 'Test Key 2',
          keyPrefix: 'almyty_34',
          isActive: true,
          createdAt: new Date(),
          lastUsedAt: new Date(),
          expiresAt: undefined,
          scopes: undefined,
        },
      ];

      authService.getUserApiKeys.mockResolvedValue(mockApiKeys as any);

      const result = await controller.getApiKeys(mockUser);

      expect(result.success).toBe(true);
      expect(result.message).toBe('API keys retrieved successfully');
      expect(result.data.apiKeys).toEqual(mockApiKeys);
      expect(authService.getUserApiKeys).toHaveBeenCalledWith('user-1');
    });
  });

  describe('revokeApiKey', () => {
    it('should revoke API key successfully', async () => {
      const mockUser = { id: 'user-1' } as any;

      authService.revokeApiKey.mockResolvedValue();

      const result = await controller.revokeApiKey(mockUser, 'key-1');

      expect(result.success).toBe(true);
      expect(result.data).toBeNull();
      expect(result.message).toBe('API key revoked successfully');
      expect(authService.revokeApiKey).toHaveBeenCalledWith('key-1', 'user-1');
    });
  });
});