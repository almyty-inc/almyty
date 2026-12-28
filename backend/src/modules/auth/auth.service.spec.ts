import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { BadRequestException, UnauthorizedException, ForbiddenException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';

// compare passes through to the real bcrypt; the mock only records calls,
// so the timing-equalisation test can assert the comparison happens.
jest.mock('bcryptjs', () => {
  const actual = jest.requireActual('bcryptjs');
  return { ...actual, compare: jest.fn((...args: unknown[]) => (actual.compare as (...a: unknown[]) => unknown)(...args)) };
});

import { AuthService, JwtPayload } from './auth.service';
import { User } from '../../entities/user.entity';
import { AuthSessionService } from './auth-session.service';
import { ApiKey } from '../../entities/api-key.entity';
import { Organization } from '../../entities/organization.entity';
import { UserOrganization, OrganizationRole } from '../../entities/user-organization.entity';
import { CreateUserDto } from './dto/create-user.dto';
import { LoginDto } from './dto/login.dto';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AuditAction } from '../../entities/audit-log.entity';
import { MailService } from '../mail/mail.service';
import { ReferralsService } from '../referrals/referrals.service';
import { CaptchaService } from './captcha.service';
import { realJwtService, signExpiredTestJwt, signTestJwt } from '../../test/jwt';

describe('AuthService', () => {
  let service: AuthService;
  let mailService: any;
  let userRepository: jest.Mocked<Repository<User>>;
  let apiKeyRepository: jest.Mocked<Repository<ApiKey>>;
  let organizationRepository: jest.Mocked<Repository<Organization>>;
  let userOrganizationRepository: jest.Mocked<Repository<UserOrganization>>;
  let jwtService: jest.Mocked<JwtService>;
  let authSessions: any;
  let referralsService: any;
  let captchaService: any;
  let auditLogService: any;

  beforeEach(async () => {
    // register() now wraps user + org + membership in a DB transaction,
    // so we need a `manager.transaction` that runs the callback with a
    // transactional manager whose .create/.save delegate straight to the
    // repository mocks. That keeps every existing repository assertion
    // (e.g. expect(userRepository.save).toHaveBeenCalled()) working
    // without rewriting every call site.
    const transactionalManager = {
      create: (entityClass: any, data: any) => {
        if (entityClass === User) return mockUserRepository.create(data);
        if (entityClass === Organization) return mockOrganizationRepository.create(data);
        if (entityClass === UserOrganization) return mockUserOrganizationRepository.create(data);
        return data;
      },
      save: (entityClass: any, entity: any) => {
        if (entityClass === User) return mockUserRepository.save(entity);
        if (entityClass === Organization) return mockOrganizationRepository.save(entity);
        if (entityClass === UserOrganization) return mockUserOrganizationRepository.save(entity);
        return entity;
      },
    };
    const mockManager = {
      transaction: jest.fn(async (cb: any) => cb(transactionalManager)),
    };

    const mockUserRepository = {
      findOne: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
      find: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      manager: mockManager,
    };

    const mockApiKeyRepository = {
      findOne: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
      delete: jest.fn(),
      find: jest.fn(),
    };

    const mockOrganizationRepository = {
      findOne: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
    };

    const mockUserOrganizationRepository = {
      create: jest.fn(),
      save: jest.fn(),
      // createApiKey checks membership before stamping a caller-supplied
      // org on a key; default to "yes, a member" so the existing cases
      // exercise what they were written for.
      findOne: jest.fn().mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', isActive: true }),
    };

    const mockJwtService = {
      sign: jest.fn(),
      verify: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        {
          provide: getRepositoryToken(User),
          useValue: mockUserRepository,
        },
        {
          provide: getRepositoryToken(ApiKey),
          useValue: mockApiKeyRepository,
        },
        {
          provide: getRepositoryToken(Organization),
          useValue: mockOrganizationRepository,
        },
        {
          provide: getRepositoryToken(UserOrganization),
          useValue: mockUserOrganizationRepository,
        },
        {
          provide: JwtService,
          useValue: mockJwtService,
        },
        {
          provide: AuditLogService,
          useValue: {
            log: jest.fn().mockResolvedValue(null),
            logCreate: jest.fn().mockResolvedValue(null),
            logUpdate: jest.fn().mockResolvedValue(null),
            logDelete: jest.fn().mockResolvedValue(null),
            logToolExecution: jest.fn().mockResolvedValue(null),
            logGatewayRequest: jest.fn().mockResolvedValue(null),
            logRunEvent: jest.fn().mockResolvedValue(null),
            computeChanges: jest.fn().mockReturnValue([]),
            findAll: jest.fn().mockResolvedValue({ data: [], total: 0, page: 1, limit: 50, totalPages: 0 }),
            getResourceHistory: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: MailService,
          useValue: { sendPasswordReset: jest.fn().mockResolvedValue(true), sendInvitation: jest.fn().mockResolvedValue(true), sendEmailVerification: jest.fn().mockResolvedValue(true), send: jest.fn().mockResolvedValue(true) },
        },
        {
          provide: AuthSessionService,
          useValue: {
            start: jest.fn(async (_userId: string, options: any = {}) => ({
              id: 'sess-1',
              refreshJti: 'jti-1',
              ssoOrganizationId: options.ssoOrganizationId ?? null,
            })),
            rotate: jest.fn(async () => ({ id: 'sess-1', refreshJti: 'jti-2', ssoOrganizationId: null })),
            revoke: jest.fn(),
          },
        },
        {
          provide: ReferralsService,
          useValue: { attributeSignup: jest.fn().mockResolvedValue(null) },
        },
        {
          provide: CaptchaService,
          // Disabled by default (ships dark) so existing register tests are
          // unaffected; individual tests flip isEnabled/verify as needed.
          useValue: {
            isEnabled: jest.fn().mockReturnValue(false),
            verify: jest.fn().mockResolvedValue(true),
          },
        },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    userRepository = module.get(getRepositoryToken(User));
    apiKeyRepository = module.get(getRepositoryToken(ApiKey));
    organizationRepository = module.get(getRepositoryToken(Organization));
    userOrganizationRepository = module.get(getRepositoryToken(UserOrganization));
    jwtService = module.get(JwtService);
    authSessions = module.get(AuthSessionService);
    mailService = module.get(MailService);
    referralsService = module.get(ReferralsService);
    captchaService = module.get(CaptchaService);
    auditLogService = module.get(AuditLogService);

    // Reset repository mocks but not bcrypt mocks
    userRepository.findOne.mockReset();
    userRepository.create.mockReset();
    userRepository.save.mockReset();
    apiKeyRepository.findOne.mockReset();
    organizationRepository.findOne.mockReset();
    organizationRepository.create.mockReset();
    organizationRepository.save.mockReset();
    userOrganizationRepository.create.mockReset();
    userOrganizationRepository.save.mockReset();
    jwtService.sign.mockReset();
  });

  describe('register', () => {
    const createUserDto: CreateUserDto = {
      email: 'test@example.com',
      password: 'SecurePassword123!',
      firstName: 'John',
      lastName: 'Doe',
      organizationName: 'Test Organization',
    };

    it('should register a new user successfully', async () => {
      // Mock user doesn't exist
      userRepository.findOne.mockResolvedValue(null);

      // Mock organization name available
      organizationRepository.findOne.mockResolvedValue(null);

      let savedUser: User;
      userRepository.create.mockImplementation((userData) => userData as User);
      userRepository.save.mockImplementation((user) => {
        savedUser = { ...user, id: 'user-123' } as User;
        return Promise.resolve(savedUser);
      });

      // Mock organization creation
      const mockOrganization = {
        id: 'org-123',
        name: createUserDto.organizationName,
        plan: 'free',
        isActive: true,
      } as Organization;

      organizationRepository.create.mockReturnValue(mockOrganization);
      organizationRepository.save.mockResolvedValue(mockOrganization);

      // Mock user organization creation
      const mockUserOrganization = {
        userId: 'user-123',
        organizationId: mockOrganization.id,
        role: OrganizationRole.OWNER,
      } as UserOrganization;

      userOrganizationRepository.create.mockReturnValue(mockUserOrganization);
      userOrganizationRepository.save.mockResolvedValue(mockUserOrganization);

      // Mock JWT token generation
      jwtService.sign.mockReturnValue('mock-token');

      // Mock the second findOne call in generateTokens (with relationships)
      const userWithOrgs = {
        id: 'user-123',
        email: createUserDto.email,
        firstName: createUserDto.firstName,
        lastName: createUserDto.lastName,
        organizationMemberships: [{
          id: 'membership-1',
          userId: 'user-123',
          organizationId: mockOrganization.id,
          role: OrganizationRole.OWNER,
          isActive: true,
          inviteAccepted: true,
          joinedAt: new Date(),
          organization: mockOrganization,
        } as any],
        fullName: `${createUserDto.firstName} ${createUserDto.lastName}`,
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;
      // Sequence: 1) duplicate-email check, 2) fire-and-forget
      // verification-email lookup (register kicks it off before token
      // generation), 3) generateTokens re-reads the user with orgs.
      userRepository.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(userWithOrgs);

      const result = await service.register(createUserDto);

      // No session for an unconfirmed address: login refuses one with
      // EMAIL_NOT_VERIFIED, so tokens minted here would open the app only
      // until they expired and then lock the new user out.
      expect(result).toEqual({ email: createUserDto.email, verificationRequired: true });
      expect(jwtService.sign).not.toHaveBeenCalled();

      // Verify password was actually hashed with bcrypt
      expect(savedUser.passwordHash).toBeDefined();
      expect(savedUser.passwordHash).not.toBe(createUserDto.password);

      // Verify the hash is actually valid
      const isPasswordValid = await bcrypt.compare(createUserDto.password, savedUser.passwordHash);
      expect(isPasswordValid).toBe(true);

      expect(userRepository.create).toHaveBeenCalled();
      expect(userRepository.save).toHaveBeenCalled();
      expect(organizationRepository.create).toHaveBeenCalled();
      expect(organizationRepository.save).toHaveBeenCalled();
      expect(userOrganizationRepository.create).toHaveBeenCalled();
      expect(userOrganizationRepository.save).toHaveBeenCalled();
    });

    // ── Referral attribution hook (additive, post-transaction) ──────────

    function mockSuccessfulRegistration() {
      const mockOrganization = {
        id: 'org-123',
        name: createUserDto.organizationName,
        plan: 'free',
        isActive: true,
      } as Organization;
      userRepository.create.mockImplementation((userData) => userData as User);
      userRepository.save.mockImplementation((user) =>
        Promise.resolve({ ...user, id: 'user-123' } as User),
      );
      organizationRepository.create.mockReturnValue(mockOrganization);
      organizationRepository.save.mockResolvedValue(mockOrganization);
      userOrganizationRepository.create.mockReturnValue({} as UserOrganization);
      userOrganizationRepository.save.mockResolvedValue({} as UserOrganization);
      jwtService.sign.mockReturnValue('mock-token');
      const userWithOrgs = {
        id: 'user-123',
        email: createUserDto.email,
        organizationMemberships: [],
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;
      // Sequence: 1) duplicate-email check, 2) fire-and-forget
      // verification-email lookup (register kicks it off before token
      // generation), 3) generateTokens re-reads the user with orgs.
      userRepository.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(userWithOrgs);
      organizationRepository.findOne.mockResolvedValue(null); // org name available
    }

    it('attributes the signup when a referral code is present in the context', async () => {
      mockSuccessfulRegistration();

      await service.register(createUserDto, { referralCode: 'ABCD2345', ipAddress: '203.0.113.9' });

      expect(referralsService.attributeSignup).toHaveBeenCalledWith({
        userId: 'user-123',
        organizationId: 'org-123',
        email: createUserDto.email,
        referralCode: 'ABCD2345',
        ipAddress: '203.0.113.9',
      });
    });

    it('does not attribute when no referral code is provided', async () => {
      mockSuccessfulRegistration();

      await service.register(createUserDto);

      expect(referralsService.attributeSignup).not.toHaveBeenCalled();
    });

    it('still registers successfully when attribution throws', async () => {
      mockSuccessfulRegistration();
      referralsService.attributeSignup.mockRejectedValueOnce(new Error('referral system down'));

      const result = await service.register(createUserDto, { referralCode: 'ABCD2345' });

      expect(result.verificationRequired).toBe(true);
    });

    it('auto-provisions the default "Everyone" team and joins the owner as LEAD on register', async () => {
      // Capture the team + user-team rows that the register transaction
      // tries to save. The existing transactionalManager passes Team /
      // UserTeam saves through unchanged (returns `data`); we layer a
      // spy on top to assert against them. Regression for the original
      // teams-empty-for-fresh-org bug: register() used to create the
      // user + organization + user-organization rows but never
      // provisioned the default team, so a freshly-signed-up org owner
      // saw an empty Teams tab and was blocked from any team-scoped
      // visibility option in the create-API / create-tool dialogs.
      const teamSaves: any[] = [];
      const userTeamSaves: any[] = [];
      const savedOrg: any = { id: 'org-123', name: createUserDto.organizationName, plan: 'free', isActive: true };
      const userRepo: any = (service as any).userRepository;
      const orgRepo: any = (service as any).organizationRepository;
      // Replace the manager.transaction so we can pass our own
      // entity-aware save spies and stamp savedTeam.id.
      userRepo.manager.transaction = jest.fn(async (cb: any) => cb({
        create: (entityClass: any, data: any) => data,
        save: jest.fn(async (entityClass: any, entity: any) => {
          const name = entityClass?.name ?? '';
          if (name === 'User') return { ...entity, id: 'user-123' };
          if (name === 'Organization') return savedOrg;
          if (name === 'UserOrganization') return entity;
          if (name === 'Team') {
            const saved = { ...entity, id: 'team-default' };
            teamSaves.push(saved);
            return saved;
          }
          if (name === 'UserTeam') {
            userTeamSaves.push(entity);
            return entity;
          }
          return entity;
        }),
      }));

      userRepo.findOne.mockResolvedValueOnce(null); // user not found
      userRepo.findOne.mockResolvedValueOnce(null); // fire-and-forget verification lookup
      orgRepo.findOne.mockResolvedValue(null); // org name available
      jwtService.sign.mockReturnValue('mock-token');
      // The token generation reads the user back with memberships.
      userRepo.findOne.mockResolvedValueOnce({
        id: 'user-123',
        email: createUserDto.email,
        firstName: createUserDto.firstName,
        lastName: createUserDto.lastName,
        organizationMemberships: [],
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any);

      await service.register(createUserDto);

      expect(teamSaves).toHaveLength(1);
      expect(teamSaves[0]).toMatchObject({
        organizationId: savedOrg.id,
        name: 'Everyone',
        isDefault: true,
      });
      expect(userTeamSaves).toHaveLength(1);
      expect(userTeamSaves[0]).toMatchObject({
        userId: 'user-123',
        teamId: 'team-default',
        role: 'lead',
        isActive: true,
      });
    });


    it('should throw error if user already exists', async () => {
      const existingUser = { id: 'existing-user' } as User;
      userRepository.findOne.mockResolvedValue(existingUser);

      await expect(service.register(createUserDto))
        .rejects
        .toThrow(new BadRequestException('User with this email already exists'));
    });

    it('should throw error if organization name is taken', async () => {
      // Mock user doesn't exist
      userRepository.findOne.mockResolvedValue(null);

      // Password hashing is mocked globally

      // Mock user creation and save
      const mockUser = { id: 'user-123' } as User;
      userRepository.create.mockReturnValue(mockUser);
      userRepository.save.mockResolvedValue(mockUser);

      // Mock organization name availability check
      userRepository.findOne.mockResolvedValue(null); // User doesn't exist
      jest.spyOn(service, 'isOrganizationNameAvailable').mockResolvedValue(false);

      await expect(service.register(createUserDto))
        .rejects
        .toThrow(new BadRequestException('Organization name is already taken'));
    });

    // ── Signup abuse protection ─────────────────────────────────────────

    describe('email normalization + dedupe', () => {
      it('dedupes gmail dot-injection aliases against an existing account', async () => {
        // A user already exists under the canonical normalizedEmail; the
        // dotted alias must be rejected as a duplicate.
        const dotted: CreateUserDto = { ...createUserDto, email: 'f.o.o@gmail.com' };
        userRepository.findOne.mockResolvedValue({ id: 'existing' } as User);

        await expect(service.register(dotted))
          .rejects
          .toThrow(new BadRequestException('User with this email already exists'));

        // The dedupe lookup must include the normalized form.
        const call = userRepository.findOne.mock.calls[0][0] as any;
        expect(call.where).toEqual(
          expect.arrayContaining([
            { email: 'f.o.o@gmail.com' },
            { normalizedEmail: 'foo@gmail.com' },
          ]),
        );
      });

      it('stores the normalized email (dots + tag stripped) on a new account', async () => {
        const tagged: CreateUserDto = { ...createUserDto, email: 'f.o.o+promo@gmail.com' };
        organizationRepository.findOne.mockResolvedValue(null);
        organizationRepository.create.mockReturnValue({ id: 'org-1' } as Organization);
        organizationRepository.save.mockResolvedValue({ id: 'org-1' } as Organization);
        userOrganizationRepository.create.mockReturnValue({} as UserOrganization);
        userOrganizationRepository.save.mockResolvedValue({} as UserOrganization);
        jwtService.sign.mockReturnValue('mock-token');

        let created: any;
        userRepository.create.mockImplementation((u) => { created = u; return u as User; });
        userRepository.save.mockImplementation((u) => Promise.resolve({ ...u, id: 'user-1' } as User));
        userRepository.findOne
          .mockResolvedValueOnce(null) // dedupe check
          .mockResolvedValueOnce(null) // verification lookup
          .mockResolvedValueOnce({ id: 'user-1', organizationMemberships: [] } as any);

        await service.register(tagged);

        expect(created.email).toBe('f.o.o+promo@gmail.com'); // raw preserved
        expect(created.normalizedEmail).toBe('foo@gmail.com'); // canonicalized
      });
    });

    describe('disposable email rejection', () => {
      it('rejects a known disposable domain before any DB write', async () => {
        const disposable: CreateUserDto = { ...createUserDto, email: 'bot@mailinator.com' };

        await expect(service.register(disposable))
          .rejects
          .toThrow(/Disposable email addresses are not allowed/);

        expect(userRepository.findOne).not.toHaveBeenCalled();
      });

      it('accepts a normal domain', async () => {
        mockSuccessfulRegistration();
        const result = await service.register(createUserDto);
        expect(result.verificationRequired).toBe(true);
      });
    });

    describe('CAPTCHA gate', () => {
      it('is a no-op when unconfigured (register proceeds)', async () => {
        captchaService.isEnabled.mockReturnValue(false);
        mockSuccessfulRegistration();

        const result = await service.register(createUserDto);

        expect(result.verificationRequired).toBe(true);
        expect(captchaService.verify).not.toHaveBeenCalled();
      });

      it('rejects when enabled and the token is missing/invalid', async () => {
        captchaService.isEnabled.mockReturnValue(true);
        captchaService.verify.mockResolvedValue(false);

        await expect(service.register({ ...createUserDto, captchaToken: 'bad' }))
          .rejects
          .toThrow(new BadRequestException('CAPTCHA verification failed'));

        // Rejected before touching the DB.
        expect(userRepository.findOne).not.toHaveBeenCalled();
      });

      it('proceeds when enabled and the token verifies', async () => {
        captchaService.isEnabled.mockReturnValue(true);
        captchaService.verify.mockResolvedValue(true);
        mockSuccessfulRegistration();

        const result = await service.register({ ...createUserDto, captchaToken: 'good' });

        expect(result.verificationRequired).toBe(true);
        expect(captchaService.verify).toHaveBeenCalledWith('good', undefined);
      });
    });

    // Test stacks only: an address on exactly AUTO_VERIFY_EMAIL_DOMAIN is
    // confirmed at once so an automated journey can sign up and sign in.
    describe('AUTO_VERIFY_EMAIL_DOMAIN', () => {
      const saved = process.env.AUTO_VERIFY_EMAIL_DOMAIN;
      afterEach(() => {
        if (saved === undefined) delete process.env.AUTO_VERIFY_EMAIL_DOMAIN;
        else process.env.AUTO_VERIFY_EMAIL_DOMAIN = saved;
      });

      function capturedUser(): any {
        const calls = userRepository.create.mock.calls as any[];
        const [created] = calls[calls.length - 1];
        return created;
      }

      it('confirms an address on exactly that domain, mails nothing, and lets it sign in straight away', async () => {
        process.env.AUTO_VERIFY_EMAIL_DOMAIN = 'test.almyty.com';
        mockSuccessfulRegistration();
        const verifySpy = jest.spyOn(service, 'requestEmailVerification');

        const result = await service.register({ ...createUserDto, email: 'journey-1@test.almyty.com' });

        expect(result).toEqual({ email: 'journey-1@test.almyty.com', verificationRequired: false });
        const created = capturedUser();
        expect(created.isVerified).toBe(true);
        expect(created.verifiedAt).toBeInstanceOf(Date);
        expect(verifySpy).not.toHaveBeenCalled();

        // The sign-in that follows: validateUser no longer refuses it.
        const passwordHash = await bcrypt.hash(createUserDto.password, 4);
        userRepository.findOne.mockReset();
        userRepository.findOne.mockResolvedValueOnce({
          ...created, id: 'user-123', passwordHash, isActive: true, organizationMemberships: [],
        });
        await expect(service.validateUser('journey-1@test.almyty.com', createUserDto.password))
          .resolves.toEqual(expect.objectContaining({ id: 'user-123' }));
      });

      it.each([
        'someone@evil-test.almyty.com',
        'someone@test.almyty.com.evil.com',
        'someone@sub.test.almyty.com',
        'someone@almyty.com',
      ])('leaves %s unconfirmed and mails the link', async (email) => {
        process.env.AUTO_VERIFY_EMAIL_DOMAIN = 'test.almyty.com';
        mockSuccessfulRegistration();
        const verifySpy = jest.spyOn(service, 'requestEmailVerification');

        const result = await service.register({ ...createUserDto, email });

        expect(result.verificationRequired).toBe(true);
        expect(capturedUser().isVerified).toBe(false);
        expect(capturedUser().verifiedAt).toBeUndefined();
        expect(verifySpy).toHaveBeenCalledWith('user-123');
      });

      it('changes nothing when unset', async () => {
        delete process.env.AUTO_VERIFY_EMAIL_DOMAIN;
        mockSuccessfulRegistration();
        const verifySpy = jest.spyOn(service, 'requestEmailVerification');

        const result = await service.register({ ...createUserDto, email: 'journey-1@test.almyty.com' });

        expect(result.verificationRequired).toBe(true);
        expect(capturedUser().isVerified).toBe(false);
        expect(verifySpy).toHaveBeenCalledWith('user-123');

        // And that account is still refused a session until it confirms.
        const passwordHash = await bcrypt.hash(createUserDto.password, 4);
        userRepository.findOne.mockReset();
        userRepository.findOne.mockResolvedValueOnce({
          ...capturedUser(), id: 'user-123', passwordHash, isActive: true, organizationMemberships: [],
        });
        await expect(service.validateUser('journey-1@test.almyty.com', createUserDto.password))
          .rejects.toThrow(ForbiddenException);
      });
    });

    // A self-hosted install with no mail provider cannot deliver the
    // verification link, so its first account would never sign in. Only
    // that first account, on an empty users table, is confirmed at creation;
    // an install that can send mail (almyty's own) never takes this path.
    describe('install without outbound email', () => {
      let txQuery: jest.Mock;
      let txCount: jest.Mock;

      function withUserCount(count: number) {
        txQuery = jest.fn().mockResolvedValue([]);
        txCount = jest.fn().mockResolvedValue(count);
        const original = (userRepository as any).manager.transaction;
        (userRepository as any).manager.transaction = jest.fn(async (cb: any) =>
          original(async (m: any) => cb({ ...m, query: txQuery, count: txCount })),
        );
      }

      function capturedUser(): any {
        const calls = userRepository.create.mock.calls as any[];
        return calls[calls.length - 1][0];
      }

      it('confirms the first account on an empty install and mails nothing', async () => {
        mailService.isConfigured = jest.fn().mockReturnValue(false);
        withUserCount(0);
        mockSuccessfulRegistration();
        const verifySpy = jest.spyOn(service, 'requestEmailVerification');

        const result = await service.register(createUserDto);

        expect(result.verificationRequired).toBe(false);
        expect(capturedUser().isVerified).toBe(true);
        expect(capturedUser().verifiedAt).toBeInstanceOf(Date);
        expect(verifySpy).not.toHaveBeenCalled();
        expect(txQuery).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock($1)', [expect.any(Number)]);
      });

      it('still requires confirmation for every later account', async () => {
        mailService.isConfigured = jest.fn().mockReturnValue(false);
        withUserCount(1);
        mockSuccessfulRegistration();

        const result = await service.register(createUserDto);

        expect(result.verificationRequired).toBe(true);
        expect(capturedUser().isVerified).toBe(false);
      });

      it('never applies when email is configured, even on an empty install', async () => {
        mailService.isConfigured = jest.fn().mockReturnValue(true);
        withUserCount(0);
        mockSuccessfulRegistration();
        const verifySpy = jest.spyOn(service, 'requestEmailVerification');

        const result = await service.register(createUserDto);

        expect(result.verificationRequired).toBe(true);
        expect(capturedUser().isVerified).toBe(false);
        expect(verifySpy).toHaveBeenCalledWith('user-123');
        expect(txCount).not.toHaveBeenCalled();
      });
    });
  });

  describe('login', () => {
    const loginDto: LoginDto = {
      email: 'test@example.com',
      password: 'SecurePassword123!',
    };

    it('should login user successfully', async () => {
      // Create a real password hash
      const passwordHash = await bcrypt.hash(loginDto.password, 12);

      const mockUser = {
        id: 'user-123',
        email: loginDto.email,
        isActive: true,
        isVerified: true,
        verifiedAt: new Date(),
        passwordHash,
        organizationMemberships: [],
      } as User;

      userRepository.findOne.mockResolvedValue(mockUser);
      userRepository.save.mockResolvedValue(mockUser);
      jwtService.sign.mockReturnValue('mock-token');

      const result = await service.login(loginDto);

      expect(result).toEqual({
        accessToken: 'mock-token',
        refreshToken: 'mock-token',
        expiresIn: 86400,
      });

      expect(userRepository.findOne).toHaveBeenCalledWith({
        where: { email: loginDto.email },
        relations: { organizationMemberships: { organization: true } },
      });
      // lastLoginAt goes in as a scoped UPDATE of that one column, not a
      // save() of the row read before the password check.
      expect(userRepository.update).toHaveBeenCalledWith(
        { id: 'user-123' },
        expect.objectContaining({ lastLoginAt: expect.any(Date) }),
      );
    });

    /**
     * The HTTP route authenticates through LocalAuthGuard and then only
     * wanted tokens, so it called generateTokens() directly and this
     * method was reached by nothing. Two things silently never happened
     * on any sign-in as a result: lastLoginAt was never written (the
     * users screen reads it and showed every account as never having
     * signed in) and no AuditAction.LOGIN row was ever recorded, so the
     * audit trail held no sign-in events at all.
     */
    it('records the sign-in: lastLoginAt plus an audit row', async () => {
      const mockUser = {
        id: 'user-123',
        email: 'test@example.com',
        organizationMemberships: [
          { organizationId: 'org-1', role: 'owner', organization: { id: 'org-1', name: 'Org' } },
        ],
      } as any;

      jwtService.sign.mockReturnValue('mock-token');
      userRepository.findOne.mockResolvedValue(mockUser);

      await service.completeLogin(mockUser);

      expect(userRepository.update).toHaveBeenCalledWith(
        { id: 'user-123' },
        expect.objectContaining({ lastLoginAt: expect.any(Date) }),
      );
      expect(auditLogService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          userId: 'user-123',
          action: AuditAction.LOGIN,
        }),
      );
    });

    it('should throw error for invalid credentials', async () => {
      userRepository.findOne.mockResolvedValue(null);

      await expect(service.login(loginDto))
        .rejects
        .toThrow(new UnauthorizedException('Invalid credentials'));
    });

    it('should throw error for wrong password', async () => {
      // Hash a different password than what will be provided
      const passwordHash = await bcrypt.hash('DifferentPassword123!', 12);

      const mockUser = {
        id: 'user-123',
        email: loginDto.email,
        isActive: true,
        passwordHash,
      } as User;

      userRepository.findOne.mockResolvedValue(mockUser);

      await expect(service.login(loginDto))
        .rejects
        .toThrow(new UnauthorizedException('Invalid credentials'));
    });
  });

  describe('validateUser', () => {
    it('should validate user with correct credentials', async () => {
      const testPassword = 'CorrectPassword123!';
      const passwordHash = await bcrypt.hash(testPassword, 12);

      const mockUser = {
        id: 'user-123',
        email: 'test@example.com',
        isActive: true,
        isVerified: true,
        verifiedAt: new Date(),
        passwordHash,
        organizationMemberships: [],
      } as User;

      userRepository.findOne.mockResolvedValue(mockUser);

      const result = await service.validateUser('test@example.com', testPassword);

      expect(result).toBe(mockUser);
      expect(userRepository.findOne).toHaveBeenCalledWith({
        where: { email: 'test@example.com' },
        relations: { organizationMemberships: { organization: true } },
      });
    });

    it('should return null for non-existent user', async () => {
      userRepository.findOne.mockResolvedValue(null);

      const result = await service.validateUser('test@example.com', 'password');

      expect(result).toBeNull();
    });

    // The response time must not say whether an address has an account:
    // an unknown, inactive or password-less account costs the same
    // cost-12 bcrypt comparison a real one does.
    it.each([
      ['unknown address', null],
      ['inactive account', { id: 'u', email: 'x@example.com', isActive: false, passwordHash: '$2b$12$abcdefghijklmnopqrstuuMPbBc5fyGT2Ce0fq5SX5HPWAkfKzkE2' }],
      ['account without a password', { id: 'u', email: 'x@example.com', isActive: true, passwordHash: null }],
    ])('spends a cost-12 bcrypt comparison on an %s', async (_label, row) => {
      // The timing an attacker sees comes from bcrypt itself: assert the
      // comparison happens, against a cost-12 hash, rather than timing it
      // (wall-clock ratios flake on a busy CI runner).
      const compare = bcrypt.compare as unknown as jest.Mock;
      compare.mockClear();
      userRepository.findOne.mockResolvedValue(row as any);
      const result = await service.validateUser('x@example.com', 'password');

      expect(result).toBeNull();
      expect(compare).toHaveBeenCalledTimes(1);
      expect(String(compare.mock.calls[0][1])).toMatch(/^\$2[aby]\$12\$/);
    });

    it('should return null for inactive user', async () => {
      const mockUser = {
        id: 'user-123',
        isActive: false,
      } as User;

      userRepository.findOne.mockResolvedValue(mockUser);

      const result = await service.validateUser('test@example.com', 'password');

      expect(result).toBeNull();
    });

    it('should return null for wrong password', async () => {
      const passwordHash = await bcrypt.hash('CorrectPassword123!', 12);

      const mockUser = {
        id: 'user-123',
        isActive: true,
        passwordHash,
      } as User;

      userRepository.findOne.mockResolvedValue(mockUser);

      const result = await service.validateUser('test@example.com', 'wrong-password');

      expect(result).toBeNull();
    });
  });

  describe('validateJwtPayload', () => {
    it('should validate JWT payload successfully', async () => {
      const mockUser = {
        id: 'user-123',
        isActive: true,
        organizationMemberships: [],
      } as User;

      const payload: JwtPayload = {
        sub: 'user-123',
        email: 'test@example.com',
        firstName: 'John',
        lastName: 'Doe',
        organizations: [],
      };

      userRepository.findOne.mockResolvedValue(mockUser);

      const result = await service.validateJwtPayload(payload);

      expect(result).toBe(mockUser);
      expect(userRepository.findOne).toHaveBeenCalledWith({
        where: { id: payload.sub },
        relations: { organizationMemberships: { organization: true } },
      });
    });

    it('should return null for non-existent user', async () => {
      const payload: JwtPayload = {
        sub: 'non-existent',
        email: 'test@example.com',
        firstName: 'John',
        lastName: 'Doe',
        organizations: [],
      };

      userRepository.findOne.mockResolvedValue(null);

      const result = await service.validateJwtPayload(payload);

      expect(result).toBeNull();
    });

    it('should return null for inactive user', async () => {
      const mockUser = {
        id: 'user-123',
        isActive: false,
      } as User;

      const payload: JwtPayload = {
        sub: 'user-123',
        email: 'test@example.com',
        firstName: 'John',
        lastName: 'Doe',
        organizations: [],
      };

      userRepository.findOne.mockResolvedValue(mockUser);

      const result = await service.validateJwtPayload(payload);

      expect(result).toBeNull();
    });
  });

  describe('validateApiKey', () => {
    it('should validate API key successfully', async () => {
      const mockApiKey = {
        id: 'api-key-123',
        keyHash: 'hashed-key',
        isActive: true,
        user: { id: 'user-123', isActive: true },
        canMakeRequest: jest.fn().mockReturnValue(true),
        updateLastUsed: jest.fn(),
      } as any;

      apiKeyRepository.findOne.mockResolvedValue(mockApiKey);

      const result = await service.validateApiKey('hashed-key');

      expect(result).toBe(mockApiKey);
      expect(apiKeyRepository.findOne).toHaveBeenCalledWith({
        where: { keyHash: 'hashed-key' },
        relations: { user: { organizationMemberships: { organization: true } }, organization: true },
      });
    });

    it('should return null for invalid API key', async () => {
      apiKeyRepository.findOne.mockResolvedValue(null);

      const result = await service.validateApiKey('invalid-key');

      expect(result).toBeNull();
    });
  });

  describe('generateTokens', () => {
    it('should generate access and refresh tokens', async () => {
      const mockUser = {
        id: 'user-123',
        email: 'test@example.com',
        firstName: 'John',
        lastName: 'Doe',
        organizationMemberships: [
          {
            organizationId: 'org-123',
            role: OrganizationRole.OWNER,
            organization: { id: 'org-123', name: 'Test Org' },
          },
        ],
      } as User;

      jwtService.sign.mockReturnValueOnce('access-token').mockReturnValueOnce('refresh-token');

      // Mock userRepository.findOne call inside generateTokens
      userRepository.findOne.mockResolvedValue(mockUser);

      const result = await service.generateTokens(mockUser);

      expect(result).toEqual({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresIn: 86400,
      });

      expect(jwtService.sign).toHaveBeenCalledTimes(2);
    });
  });

  describe('isOrganizationNameAvailable', () => {
    it('should return true if organization name is available', async () => {
      organizationRepository.findOne.mockResolvedValue(null);

      const result = await service.isOrganizationNameAvailable('Available Name');

      expect(result).toBe(true);
      expect(organizationRepository.findOne).toHaveBeenCalledWith({
        where: { name: 'Available Name' },
      });
    });

    it('should return false if organization name is taken', async () => {
      const existingOrg = { id: 'existing' } as Organization;
      organizationRepository.findOne.mockResolvedValue(existingOrg);

      const result = await service.isOrganizationNameAvailable('Taken Name');

      expect(result).toBe(false);
    });
  });

  describe('refreshToken', () => {
    // Real signing and verification: the tokens below are minted with the
    // test secret and the service verifies them with a real JwtService, so a
    // forged, expired or wrong-type token is rejected by the library rather
    // than by a stubbed verify.
    beforeEach(() => {
      (service as any).jwtService = realJwtService();
    });

    it('should refresh token successfully', async () => {
      const mockUser = {
        id: 'user-1',
        email: 'test@example.com',
        isActive: true,
        organizationMemberships: [],
      } as any;
      userRepository.findOne.mockResolvedValue(mockUser);

      const result = await service.refreshToken(
        signTestJwt({ sub: 'user-1', type: 'refresh', sid: 'sess-1', jti: 'jti-1' }, { audience: 'almyty-refresh' }),
      );

      // The session's current refresh id was redeemed, and the new pair
      // continues the same session with the rotated id.
      expect(authSessions.rotate).toHaveBeenCalledWith('sess-1', 'user-1', 'jti-1');
      const jwt = realJwtService();
      expect(jwt.verify(result.accessToken)).toEqual(expect.objectContaining({ sub: 'user-1', sid: 'sess-1' }));
      expect(jwt.verify(result.refreshToken)).toEqual(
        expect.objectContaining({ sub: 'user-1', type: 'refresh', tv: 0, sid: 'sess-1', jti: 'jti-2', aud: 'almyty-refresh' }),
      );
    });

    it('refuses a refresh token signed for the access audience', async () => {
      userRepository.findOne.mockResolvedValue({ id: 'user-1', isActive: true, organizationMemberships: [] } as any);
      await expect(
        service.refreshToken(signTestJwt({ sub: 'user-1', type: 'refresh', sid: 'sess-1', jti: 'jti-1' }, { audience: 'almyty-api' })),
      ).rejects.toThrow(UnauthorizedException);
      expect(authSessions.rotate).not.toHaveBeenCalled();
    });

    it('should throw error for invalid token type', async () => {
      await expect(
        service.refreshToken(signTestJwt({ sub: 'user-1', type: 'access' })),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rejects a refresh token signed with another secret', async () => {
      userRepository.findOne.mockResolvedValue({ id: 'user-1', isActive: true, organizationMemberships: [] } as any);

      await expect(
        service.refreshToken(signTestJwt({ sub: 'user-1', type: 'refresh' }, { secret: 'forged' })),
      ).rejects.toThrow(UnauthorizedException);
      expect(userRepository.findOne).not.toHaveBeenCalled();
    });

    it('rejects an expired refresh token', async () => {
      userRepository.findOne.mockResolvedValue({ id: 'user-1', isActive: true, organizationMemberships: [] } as any);

      await expect(
        service.refreshToken(signExpiredTestJwt({ sub: 'user-1', type: 'refresh' })),
      ).rejects.toThrow(UnauthorizedException);
      expect(userRepository.findOne).not.toHaveBeenCalled();
    });

    it('should throw error for inactive user', async () => {
      userRepository.findOne.mockResolvedValue({ id: 'user-1', isActive: false } as any);

      await expect(
        service.refreshToken(signTestJwt({ sub: 'user-1', type: 'refresh' })),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should throw error if user not found', async () => {
      userRepository.findOne.mockResolvedValue(null);

      await expect(
        service.refreshToken(signTestJwt({ sub: 'user-1', type: 'refresh' })),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should reject a refresh token whose tv is stale (revoked)', async () => {
      const mockUser = {
        id: 'user-1',
        isActive: true,
        tokenVersion: 1, // bumped after the token was issued
        organizationMemberships: [],
      } as any;
      userRepository.findOne.mockResolvedValue(mockUser);

      await expect(
        service.refreshToken(signTestJwt({ sub: 'user-1', type: 'refresh', tv: 0 })),
      ).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('createApiKey', () => {
    const lastCreateArg = (): any => {
      const calls = apiKeyRepository.create.mock.calls;
      return calls[calls.length - 1][0];
    };

    it('should create API key successfully', async () => {
      const createDto = {
        name: 'Test Key',
        organizationId: 'org-1',
      };

      const mockApiKey = { id: 'key-1', name: 'Test Key', keyPrefix: 'almyty_12' } as any;
      apiKeyRepository.create.mockReturnValue(mockApiKey);
      apiKeyRepository.save.mockResolvedValue(mockApiKey);

      const result = await service.createApiKey('user-1', createDto);

      expect(result.apiKey).toContain('almyty_');
      expect(result.keyData).toBe(mockApiKey);
      expect(apiKeyRepository.create).toHaveBeenCalled();
      expect(apiKeyRepository.save).toHaveBeenCalled();
    });

    /**
     * A platform key acts as its user on every JwtAuthGuard route, and
     * nothing on that path reads ApiKey.scopes or ApiKey.rateLimits. Both
     * were accepted and stored anyway, so a key created with ['read']
     * answered DELETE. Minting one is refused rather than enforced: there
     * is no platform scope vocabulary to enforce against, and the two
     * attenuations that exist are per gateway.
     *
     * Note this fixture used to pass `scopes: ['read:apis']` and assert
     * only that a key came back -- the shape of test that let this live.
     */
    it('refuses to mint a platform key with scopes', async () => {
      await expect(
        service.createApiKey('user-1', {
          name: 'Scoped Key',
          organizationId: 'org-1',
          scopes: ['read:apis'],
        } as any),
      ).rejects.toThrow(BadRequestException);

      expect(apiKeyRepository.save).not.toHaveBeenCalled();
    });

    it('refuses to mint a platform key with rate limits', async () => {
      await expect(
        service.createApiKey('user-1', {
          name: 'Throttled Key',
          organizationId: 'org-1',
          rateLimits: { requestsPerMinute: 60 },
        } as any),
      ).rejects.toThrow(BadRequestException);

      expect(apiKeyRepository.save).not.toHaveBeenCalled();
    });

    it('stores neither field on the key it does mint', async () => {
      apiKeyRepository.create.mockImplementation((data: any) => ({ ...data }));
      apiKeyRepository.save.mockImplementation(async (entity: any) => entity);

      await service.createApiKey('user-1', { name: 'Plain Key', organizationId: 'org-1' });

      const created = lastCreateArg();
      expect(created).not.toHaveProperty('scopes');
      expect(created).not.toHaveProperty('rateLimits');
    });

    /**
     * `expiresAt` arrives as an ISO string (the DTO validates it with
     * @IsDateString, and the dashboard sends `expiresAt?: string`), but
     * it was typed `Date` with no @Type(() => Date) and assigned
     * straight onto the entity. The row was fine -- the driver parses
     * the string -- but the object handed back carried a string where
     * every read path carries a Date, and `ApiKey.isExpired()` does
     * `new Date() > this.expiresAt`, which on a string is a
     * lexicographic comparison, not a chronological one.
     *
     * The gateway's own key endpoint already did `new Date(...)`; this
     * is the same conversion on the auth path.
     */
    it('stores expiresAt as a Date, not the ISO string it arrived as', async () => {
      apiKeyRepository.create.mockImplementation((data: any) => ({ ...data }));
      apiKeyRepository.save.mockImplementation(async (entity: any) => entity);

      const result = await service.createApiKey('user-1', {
        name: 'Expiring Key',
        organizationId: 'org-1',
        expiresAt: '2030-12-31T23:59:59.000Z',
      });

      const created = lastCreateArg();
      expect(created.expiresAt).toBeInstanceOf(Date);
      expect((created.expiresAt as Date).toISOString()).toBe('2030-12-31T23:59:59.000Z');
      expect(result.keyData.expiresAt).toBeInstanceOf(Date);
    });

    it('leaves expiresAt unset when the field is omitted', async () => {
      apiKeyRepository.create.mockImplementation((data: any) => ({ ...data }));
      apiKeyRepository.save.mockImplementation(async (entity: any) => entity);

      await service.createApiKey('user-1', { name: 'Forever Key', organizationId: 'org-1' });

      expect(lastCreateArg().expiresAt).toBeUndefined();
    });

    /**
     * ApiKeyStrategy sets `currentOrganizationId` from the stored key,
     * and that value is exactly what every per-request scope check
     * compares against. Taking the org from the request body unchecked
     * therefore let anyone with a login mint a key stamped with another
     * tenant's org and authenticate as that org on every
     * JwtAuthGuard-only route -- walking straight through the memory
     * scope checks, among others.
     */
    it('refuses to stamp an organization the caller does not belong to', async () => {
      userOrganizationRepository.findOne.mockResolvedValue(null);

      await expect(
        service.createApiKey('user-1', { name: 'x', organizationId: 'someone-elses-org' } as any),
      ).rejects.toThrow(ForbiddenException);

      expect(apiKeyRepository.save).not.toHaveBeenCalled();
    });

    it('still defaults the org from membership when none is asked for', async () => {
      userRepository.findOne.mockResolvedValue({
        id: 'user-1',
        organizationMemberships: [{ organizationId: 'org-1' }],
      } as any);
      const mockApiKey = { id: 'key-2' } as any;
      apiKeyRepository.create.mockReturnValue(mockApiKey);
      apiKeyRepository.save.mockResolvedValue(mockApiKey);

      await service.createApiKey('user-1', { name: 'cli' } as any);

      expect(apiKeyRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: 'org-1' }),
      );
    });

    // A member of two orgs minting a key with no org in the body (the CLI
    // login page did exactly this) got a key scoped to nothing, and the
    // runner sending its saved org was refused with 401.
    it("scopes a key to the caller's current org when the body names none", async () => {
      userOrganizationRepository.findOne.mockResolvedValue({
        userId: 'user-1', organizationId: 'org-2', isActive: true, status: 'active',
      } as any);
      userRepository.findOne.mockResolvedValue({
        id: 'user-1',
        organizationMemberships: [{ organizationId: 'org-1' }, { organizationId: 'org-2' }],
      } as any);
      apiKeyRepository.create.mockImplementation((k: any) => k);
      apiKeyRepository.save.mockImplementation(async (k: any) => k);

      const { keyData } = await service.createApiKey('user-1', { name: 'cli' } as any, 'org-2');

      expect(keyData.organizationId).toBe('org-2');
    });

    it('lets the org named in the body win over the current org', async () => {
      userOrganizationRepository.findOne.mockResolvedValue({
        userId: 'user-1', organizationId: 'org-1', isActive: true, status: 'active',
      } as any);
      apiKeyRepository.create.mockImplementation((k: any) => k);
      apiKeyRepository.save.mockImplementation(async (k: any) => k);

      const { keyData } = await service.createApiKey('user-1', { name: 'cli', organizationId: 'org-1' } as any, 'org-2');

      expect(keyData.organizationId).toBe('org-1');
    });

    it('still checks membership of the current org it falls back to', async () => {
      userOrganizationRepository.findOne.mockResolvedValue(null);

      await expect(service.createApiKey('user-1', { name: 'cli' } as any, 'org-gone')).rejects.toThrow(ForbiddenException);
      expect(apiKeyRepository.save).not.toHaveBeenCalled();
    });
  });

  describe('revokeApiKey', () => {
    it('should revoke API key successfully', async () => {
      const mockApiKey = { id: 'key-1', userId: 'user-1', isActive: true } as any;
      apiKeyRepository.findOne.mockResolvedValue(mockApiKey);
      apiKeyRepository.save.mockResolvedValue({ ...mockApiKey, isActive: false } as any);

      await service.revokeApiKey('key-1', 'user-1');

      expect(mockApiKey.isActive).toBe(false);
      expect(apiKeyRepository.save).toHaveBeenCalled();
    });

    it('should throw error if API key not found', async () => {
      apiKeyRepository.findOne.mockResolvedValue(null);

      await expect(service.revokeApiKey('key-1', 'user-1')).rejects.toThrow(BadRequestException);
    });
  });

  describe('getUserApiKeys', () => {
    it('should return user API keys', async () => {
      const mockKeys = [
        { id: 'key-1', name: 'Key 1' },
        { id: 'key-2', name: 'Key 2' },
      ] as any;

      apiKeyRepository.find.mockResolvedValue(mockKeys);

      const result = await service.getUserApiKeys('user-1');

      expect(result).toHaveLength(2);
      expect(apiKeyRepository.find).toHaveBeenCalledWith({
        where: expect.objectContaining({ userId: 'user-1', isActive: true }),
        order: { createdAt: 'DESC' },
      });
    });
  });

  describe('resetPassword', () => {
    it('stores only the hash of the token it mails', async () => {
      const mockUser = { id: 'user-1', email: 'test@example.com' } as any;
      userRepository.findOne.mockResolvedValue(mockUser);

      await service.resetPassword('test@example.com');

      expect(mailService.sendPasswordReset).toHaveBeenCalledWith('test@example.com', expect.any(String));
      const mailed = (mailService.sendPasswordReset as jest.Mock).mock.calls[0][1];
      const [where, columns] = (userRepository.update as jest.Mock).mock.calls[0];
      expect(where).toEqual({ id: 'user-1' });
      expect(columns.resetPasswordToken).toBe(AuthService.hashResetToken(mailed));
      expect(columns.resetPasswordToken).not.toBe(mailed);
      expect(columns.resetPasswordExpires).toBeInstanceOf(Date);
    });

    it('should not reveal if user does not exist', async () => {
      userRepository.findOne.mockResolvedValue(null);

      await service.resetPassword('nonexistent@example.com');

      expect(userRepository.update).not.toHaveBeenCalled();
      expect(mailService.sendPasswordReset).not.toHaveBeenCalled();
    });
  });

  describe('confirmPasswordReset', () => {
    it('should reset password with valid token', async () => {
      const futureDate = new Date();
      futureDate.setHours(futureDate.getHours() + 1);
      const newPassword = 'NewSecurePassword123!';

      const mockUser = {
        id: 'user-1',
        resetPasswordToken: AuthService.hashResetToken('valid-token'),
        resetPasswordExpires: futureDate,
      } as any;

      userRepository.findOne.mockResolvedValue(mockUser);

      await service.confirmPasswordReset('valid-token', newPassword);

      // Looked up by the hash, consumed only while the hash is still there.
      expect(userRepository.findOne).toHaveBeenCalledWith({
        where: { resetPasswordToken: AuthService.hashResetToken('valid-token') },
      });
      const [where, columns] = (userRepository.update as jest.Mock).mock.calls[0];
      expect(where).toEqual({ id: 'user-1', resetPasswordToken: AuthService.hashResetToken('valid-token') });
      expect(columns.resetPasswordToken).toBeNull();
      expect(columns.resetPasswordExpires).toBeNull();
      expect(columns.tokenVersion).toBe(1); // revokes existing sessions
      expect(await bcrypt.compare(newPassword, columns.passwordHash)).toBe(true);
      // A single sign-on account that sets one through the link now has a password.
      expect(columns.hasPassword).toBe(true);
    });

    it('refuses the loser of two simultaneous submissions of one link', async () => {
      userRepository.findOne.mockResolvedValue({
        id: 'user-1',
        resetPasswordToken: AuthService.hashResetToken('valid-token'),
        resetPasswordExpires: new Date(Date.now() + 60_000),
      } as any);
      (userRepository.update as jest.Mock).mockResolvedValueOnce({ affected: 0 });

      await expect(service.confirmPasswordReset('valid-token', 'NewSecurePassword123!')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should throw error for expired token', async () => {
      const pastDate = new Date();
      pastDate.setHours(pastDate.getHours() - 1);

      const mockUser = {
        id: 'user-1',
        resetPasswordToken: 'expired-token',
        resetPasswordExpires: pastDate,
      } as any;

      userRepository.findOne.mockResolvedValue(mockUser);

      await expect(service.confirmPasswordReset('expired-token', 'newPassword')).rejects.toThrow(BadRequestException);
    });

    it('should throw error for invalid token', async () => {
      userRepository.findOne.mockResolvedValue(null);

      await expect(service.confirmPasswordReset('invalid-token', 'newPassword')).rejects.toThrow(BadRequestException);
    });

    it('should reject empty/null tokens BEFORE hitting the DB (defense in depth)', async () => {
      // Regression: an empty token would `WHERE resetPasswordToken IS NULL`,
      // matching any user without a reset in flight. Today the null-expires
      // check catches this by accident — but the invariant is brittle, so
      // we now reject empty tokens up front.
      await expect(service.confirmPasswordReset('', 'newPassword')).rejects.toThrow(BadRequestException);
      await expect(service.confirmPasswordReset(null as any, 'newPassword')).rejects.toThrow(BadRequestException);
      await expect(service.confirmPasswordReset(undefined as any, 'newPassword')).rejects.toThrow(BadRequestException);
      // Critically: the DB should NOT be queried for these.
      expect(userRepository.findOne).not.toHaveBeenCalled();
    });
  });

  describe('changePassword', () => {
    it('should change password successfully', async () => {
      jest.setTimeout(15000);
      const currentPassword = 'CurrentPassword123!';
      const newPassword = 'NewPassword456!';
      const passwordHash = await bcrypt.hash(currentPassword, 12);

      const mockUser = {
        id: 'user-1',
        passwordHash,
      } as any;

      let savedUser: any;
      userRepository.findOne.mockResolvedValue(mockUser);
      userRepository.save.mockImplementation((user) => {
        savedUser = user;
        return Promise.resolve(user as any);
      });

      await service.changePassword('user-1', currentPassword, newPassword);

      expect(userRepository.save).toHaveBeenCalled();

      // Verify new password was hashed
      expect(savedUser.passwordHash).toBeDefined();
      expect(savedUser.passwordHash).not.toBe(newPassword);
      expect(savedUser.tokenVersion).toBe(1); // revokes existing sessions
      expect(savedUser.passwordHash).not.toBe(passwordHash);

      // Verify new password validates correctly
      const isNewPasswordValid = await bcrypt.compare(newPassword, savedUser.passwordHash);
      expect(isNewPasswordValid).toBe(true);

      // Verify old password no longer works
      const isOldPasswordStillValid = await bcrypt.compare(currentPassword, savedUser.passwordHash);
      expect(isOldPasswordStillValid).toBe(false);
    });

    it('should throw error if user not found', async () => {
      userRepository.findOne.mockResolvedValue(null);

      await expect(service.changePassword('user-1', 'current', 'new')).rejects.toThrow(BadRequestException);
    });

    it('should throw error if current password is wrong', async () => {
      const correctPassword = 'CorrectPassword123!';
      const passwordHash = await bcrypt.hash(correctPassword, 12);

      const mockUser = {
        id: 'user-1',
        passwordHash,
      } as any;

      userRepository.findOne.mockResolvedValue(mockUser);

      await expect(service.changePassword('user-1', 'wrongPassword', 'newPassword')).rejects.toThrow(BadRequestException);
      // The password must NOT be changed when the current one is wrong.
      expect(userRepository.save).not.toHaveBeenCalled();
    });
  });

  describe('verifyEmail', () => {
    it('should throw error for invalid verification token', async () => {
      userRepository.findOne.mockResolvedValue(null);

      await expect(service.verifyEmail('invalid-token')).rejects.toThrow(BadRequestException);
    });

    // Real signed-JWT roundtrip — the path the emailed link actually uses.
    // Mints a genuine token and verifies it end to end (no verify() mock),
    // guarding the sign -> verify -> verifiedAt chain and its security checks.
    describe('signed-token roundtrip (integration)', () => {
      const { JwtService: RealJwt } = require('@nestjs/jwt');
      const realJwt = new RealJwt({ secret: 'roundtrip-test-secret' });
      const mint = (claims: Record<string, any>) =>
        realJwt.sign(claims, { expiresIn: '7d' });

      beforeEach(() => {
        jwtService.verify.mockImplementation(((t: string) => realJwt.verify(t)) as any);
      });

      it('a real email_verify token flips verifiedAt and persists', async () => {
        const user = { id: 'user-9', email: 'ava@northwind.ai', verifiedAt: null, isVerified: false } as any;
        userRepository.findOne.mockResolvedValue(user);
        userRepository.save.mockImplementation(async (u: any) => u);

        const token = mint({ sub: 'user-9', email: 'ava@northwind.ai', purpose: 'email_verify' });
        await service.verifyEmail(token);

        expect(user.verifiedAt).toBeInstanceOf(Date);
        expect(userRepository.save).toHaveBeenCalled();
      });

      it('rejects a token whose purpose is not email_verify', async () => {
        const user = { id: 'user-9', email: 'ava@northwind.ai', verifiedAt: null } as any;
        // Faithful: the DB-token fallback (findOne by verificationToken) never
        // matches a JWT — only the id lookup returns the user.
        userRepository.findOne.mockImplementation(async ({ where }: any) =>
          where?.id === 'user-9' ? user : null);
        const token = mint({ sub: 'user-9', email: 'ava@northwind.ai', purpose: 'password_reset' });
        await expect(service.verifyEmail(token)).rejects.toThrow(BadRequestException);
        expect(user.verifiedAt).toBeNull();
      });

      it('rejects a token minted for a different email than the user now has', async () => {
        const user = { id: 'user-9', email: 'new@northwind.ai', verifiedAt: null } as any;
        userRepository.findOne.mockImplementation(async ({ where }: any) =>
          where?.id === 'user-9' ? user : null);
        const token = mint({ sub: 'user-9', email: 'old@northwind.ai', purpose: 'email_verify' });
        await expect(service.verifyEmail(token)).rejects.toThrow(BadRequestException);
        expect(user.verifiedAt).toBeNull();
      });
    });
  });

/**
 * Email verification flow (verifiedAt + signed token link). Uses direct
 * construction with per-test mocks — the flow touches only the user
 * repository, JwtService, and MailService.
 */
describe('AuthService email verification', () => {
  function makeDirect(overrides: { notifications?: any } = {}) {
    const userRepo: any = {
      findOne: jest.fn(),
      create: jest.fn((d: any) => d),
      save: jest.fn(async (u: any) => u),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      manager: { transaction: jest.fn() },
    };
    const orgRepo: any = { findOne: jest.fn().mockResolvedValue(null), create: jest.fn(), save: jest.fn() };
    const jwt: any = { sign: jest.fn().mockReturnValue('signed-token'), verify: jest.fn() };
    const mail: any = { sendEmailVerification: jest.fn().mockResolvedValue(true) };
    const audit: any = { log: jest.fn().mockResolvedValue(null) };
    const referrals: any = { attributeSignup: jest.fn().mockResolvedValue(null) };
    // Disabled-by-default CAPTCHA so register side-effect tests are unaffected.
    const captcha: any = { isEnabled: jest.fn().mockReturnValue(false), verify: jest.fn().mockResolvedValue(true) };
    const svc = new AuthService(
      userRepo,
      {} as any,
      orgRepo,
      {} as any,
      jwt,
      audit,
      mail,
      referrals,
      { start: jest.fn(async () => ({ id: 'sess-1', refreshJti: 'jti-1', ssoOrganizationId: null })) } as any,
      captcha,
      overrides.notifications,
    );
    return { svc, userRepo, orgRepo, jwt, mail };
  }

  describe('verifyEmail', () => {
    it('verifies via a signed token, stamping verifiedAt and clearing the legacy token', async () => {
      const { svc, userRepo, jwt } = makeDirect();
      const user: any = {
        id: 'u1',
        email: 'a@example.com',
        isVerified: false,
        verifiedAt: null,
        verificationToken: 'legacy',
      };
      jwt.verify.mockReturnValue({ sub: 'u1', email: 'a@example.com', purpose: 'email_verify' });
      userRepo.findOne.mockResolvedValue(user);

      await svc.verifyEmail('signed-token');

      expect(user.isVerified).toBe(true);
      expect(user.verifiedAt).toBeInstanceOf(Date);
      expect(user.verificationToken).toBeNull();
      expect(userRepo.save).toHaveBeenCalledWith(user);
    });
    it('answers with the example the sign-up link chose and the visitor\'s change, so the confirmation tab can lead to the draft', async () => {
      const { svc, userRepo, jwt } = makeDirect();
      jwt.verify.mockReturnValue({ sub: 'u1', email: 'a@example.com', purpose: 'email_verify' });
      userRepo.findOne.mockResolvedValue({
        id: 'u1',
        email: 'a@example.com',
        verifiedAt: null,
        signupAttribution: { cta: 'hero', template: 'ask-me-first', template_settings: 'travelMinutes:60' },
      });
      await expect(svc.verifyEmail('signed-token')).resolves.toEqual({ template: 'ask-me-first', settings: 'travelMinutes:60' });
    });

    it('answers template null without one, and for an id no longer in the catalog', async () => {
      const { svc, userRepo, jwt } = makeDirect();
      jwt.verify.mockReturnValue({ sub: 'u1', email: 'a@example.com', purpose: 'email_verify' });
      userRepo.findOne.mockResolvedValueOnce({ id: 'u1', email: 'a@example.com', verifiedAt: null, signupAttribution: null });
      await expect(svc.verifyEmail('signed-token')).resolves.toEqual({ template: null, settings: null });
      userRepo.findOne.mockResolvedValueOnce({ id: 'u1', email: 'a@example.com', verifiedAt: null, signupAttribution: { template: 'retired-example' } });
      await expect(svc.verifyEmail('signed-token')).resolves.toEqual({ template: null, settings: null });
    });


    it('rejects a signed token bound to a different email address', async () => {
      const { svc, userRepo, jwt } = makeDirect();
      jwt.verify.mockReturnValue({ sub: 'u1', email: 'old@example.com', purpose: 'email_verify' });
      userRepo.findOne.mockResolvedValue({ id: 'u1', email: 'new@example.com' });

      await expect(svc.verifyEmail('signed-token')).rejects.toThrow(BadRequestException);
    });

    it('does not look a value that is not a signed token up in the plaintext column', async () => {
      const { svc, userRepo, jwt } = makeDirect();
      jwt.verify.mockImplementation(() => {
        throw new Error('jwt malformed');
      });
      const user: any = { id: 'u1', isVerified: false, verifiedAt: null, verificationToken: 'db-token' };
      userRepo.findOne.mockResolvedValue(user);

      await expect(svc.verifyEmail('db-token')).rejects.toThrow(BadRequestException);

      expect(userRepo.findOne).not.toHaveBeenCalled();
      expect(user.verifiedAt).toBeNull();
    });

    it('verifies only with the email-verification audience', async () => {
      const { svc, userRepo, jwt } = makeDirect();
      jwt.verify.mockReturnValue({ sub: 'u1', email: 'a@example.com', purpose: 'email_verify' });
      userRepo.findOne.mockResolvedValue({ id: 'u1', email: 'a@example.com', verifiedAt: null });

      await svc.verifyEmail('signed-token');

      expect(jwt.verify).toHaveBeenCalledWith('signed-token', { audience: 'almyty-email-verify' });
    });

    it('rejects empty and unknown tokens', async () => {
      const { svc, userRepo, jwt } = makeDirect();
      await expect(svc.verifyEmail('')).rejects.toThrow(BadRequestException);

      jwt.verify.mockImplementation(() => {
        throw new Error('bad');
      });
      userRepo.findOne.mockResolvedValue(null);
      await expect(svc.verifyEmail('nope')).rejects.toThrow(BadRequestException);
    });
  });

  describe('requestEmailVerification', () => {
    it('mints a purpose-scoped 7d token and emails it to unverified users', async () => {
      const { svc, userRepo, jwt, mail } = makeDirect();
      userRepo.findOne.mockResolvedValue({
        id: 'u1',
        email: 'a@example.com',
        firstName: 'Ada',
        isVerified: false,
        verifiedAt: null,
      });

      const result = await svc.requestEmailVerification('u1');

      expect(result.alreadyVerified).toBe(false);
      expect(jwt.sign).toHaveBeenCalledWith(
        { sub: 'u1', email: 'a@example.com', purpose: 'email_verify' },
        { expiresIn: '7d', audience: 'almyty-email-verify' },
      );
      expect(mail.sendEmailVerification).toHaveBeenCalledWith('a@example.com', 'signed-token', 'Ada');
    });

    it('is a no-op for already-verified users', async () => {
      const { svc, userRepo, mail } = makeDirect();
      userRepo.findOne.mockResolvedValue({ id: 'u1', email: 'a@example.com', verifiedAt: new Date() });

      const result = await svc.requestEmailVerification('u1');

      expect(result.alreadyVerified).toBe(true);
      expect(mail.sendEmailVerification).not.toHaveBeenCalled();
    });
  });

  describe('sendEmailVerificationReminder (lifecycle sweep)', () => {
    it('mints a fresh verify-flow token and sends it in the reminder wording', async () => {
      const { svc, userRepo, jwt, mail } = makeDirect();
      userRepo.findOne.mockResolvedValue({ id: 'u1', email: 'a@example.com', firstName: 'Ada', isVerified: false, verifiedAt: null });

      const sent = await svc.sendEmailVerificationReminder('u1', 'https://app.example.com/lifecycle/unsubscribe?token=x');

      expect(sent).toBe(true);
      expect(jwt.sign).toHaveBeenCalledWith(
        { sub: 'u1', email: 'a@example.com', purpose: 'email_verify' },
        { expiresIn: '7d', audience: 'almyty-email-verify' },
      );
      expect(mail.sendEmailVerification).toHaveBeenCalledWith('a@example.com', 'signed-token', 'Ada', {
        reminder: true,
        unsubscribeUrl: 'https://app.example.com/lifecycle/unsubscribe?token=x',
        final: false,
      });
    });

    it('sends nothing, and says so, once the account is verified or gone', async () => {
      const { svc, userRepo, mail } = makeDirect();
      userRepo.findOne.mockResolvedValueOnce({ id: 'u1', email: 'a@example.com', verifiedAt: new Date() });
      expect(await svc.sendEmailVerificationReminder('u1')).toBe(false);
      userRepo.findOne.mockResolvedValueOnce({ id: 'u1', email: 'a@example.com', isVerified: true, verifiedAt: null });
      expect(await svc.sendEmailVerificationReminder('u1')).toBe(false);
      userRepo.findOne.mockResolvedValueOnce(null);
      expect(await svc.sendEmailVerificationReminder('u1')).toBe(false);
      expect(mail.sendEmailVerification).not.toHaveBeenCalled();
    });

    it('reports a failed send so the sweep does not record it', async () => {
      const { svc, userRepo, mail } = makeDirect();
      userRepo.findOne.mockResolvedValue({ id: 'u1', email: 'a@example.com', isVerified: false, verifiedAt: null });
      mail.sendEmailVerification.mockResolvedValue(false);
      expect(await svc.sendEmailVerificationReminder('u1')).toBe(false);
    });
  });

  describe('email-verification enforcement on login', () => {
    it('rejects an unverified user with EMAIL_NOT_VERIFIED and issues no token', async () => {
      const { svc, userRepo, jwt } = makeDirect();
      const passwordHash = await bcrypt.hash('Password123!', 4);
      userRepo.findOne.mockResolvedValue({
        id: 'u1',
        email: 'a@example.com',
        passwordHash,
        isActive: true,
        isVerified: false,
        verifiedAt: null,
        organizationMemberships: [],
      });

      // Correct password but unverified -> specific ForbiddenException.
      let thrown: any;
      try {
        await svc.validateUser('a@example.com', 'Password123!');
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(ForbiddenException);
      const resp: any = thrown.getResponse();
      expect(resp.code).toBe('EMAIL_NOT_VERIFIED');
      expect(resp.email).toBe('a@example.com');
      // login() goes through validateUser, so it must reject the same way
      // and never mint a token.
      await expect(
        svc.login({ email: 'a@example.com', password: 'Password123!' } as any),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(jwt.sign).not.toHaveBeenCalled();
    });

    it('does not reveal verification state when the password is wrong', async () => {
      const { svc, userRepo } = makeDirect();
      const passwordHash = await bcrypt.hash('Password123!', 4);
      userRepo.findOne.mockResolvedValue({
        id: 'u1',
        email: 'a@example.com',
        passwordHash,
        isActive: true,
        isVerified: false,
        verifiedAt: null,
        organizationMemberships: [],
      });

      // Wrong password short-circuits to null before the verification gate,
      // so an attacker cannot use the specific error as an oracle.
      const user = await svc.validateUser('a@example.com', 'WrongPassword!');
      expect(user).toBeNull();
    });

    it('lets a verified user log in normally (founder / existing base unaffected)', async () => {
      const { svc, userRepo, jwt } = makeDirect();
      const passwordHash = await bcrypt.hash('Password123!', 4);
      const verified = {
        id: 'founder',
        email: 'founder@almyty.com',
        firstName: 'Fran',
        lastName: 'B',
        passwordHash,
        isActive: true,
        isVerified: true,
        verifiedAt: new Date('2024-01-01'),
        tokenVersion: 0,
        organizationMemberships: [],
      };
      userRepo.findOne.mockResolvedValue(verified);

      const user = await svc.validateUser('founder@almyty.com', 'Password123!');
      expect(user).not.toBeNull();
      expect(user!.id).toBe('founder');

      const tokens = await svc.login({ email: 'founder@almyty.com', password: 'Password123!' } as any);
      expect(tokens.accessToken).toBeTruthy();
      expect(jwt.sign).toHaveBeenCalled();
    });

    it('lets a legacy verified user (verifiedAt set, isVerified false) log in', async () => {
      const { svc, userRepo } = makeDirect();
      const passwordHash = await bcrypt.hash('Password123!', 4);
      userRepo.findOne.mockResolvedValue({
        id: 'legacy',
        email: 'legacy@almyty.com',
        passwordHash,
        isActive: true,
        isVerified: false,
        verifiedAt: new Date('2023-06-01'),
        organizationMemberships: [],
      });

      const user = await svc.validateUser('legacy@almyty.com', 'Password123!');
      expect(user).not.toBeNull();
    });
  });

  describe('requestEmailVerificationByEmail (unauthenticated resend)', () => {
    it('sends a fresh link for an unverified account', async () => {
      const { svc, userRepo, jwt, mail } = makeDirect();
      userRepo.findOne.mockResolvedValue({
        id: 'u1',
        email: 'a@example.com',
        firstName: 'Ada',
        isVerified: false,
        verifiedAt: null,
      });
      jwt.sign.mockReturnValue('verify-token');

      await svc.requestEmailVerificationByEmail('a@example.com');

      expect(mail.sendEmailVerification).toHaveBeenCalledWith('a@example.com', 'verify-token', 'Ada');
    });

    it('no-ops (no mail) for an already-verified account', async () => {
      const { svc, userRepo, mail } = makeDirect();
      userRepo.findOne.mockResolvedValue({
        id: 'u1',
        email: 'a@example.com',
        isVerified: true,
        verifiedAt: new Date(),
      });

      await svc.requestEmailVerificationByEmail('a@example.com');

      expect(mail.sendEmailVerification).not.toHaveBeenCalled();
    });

    it('no-ops (no mail) for an unknown address — no enumeration oracle', async () => {
      const { svc, userRepo, mail } = makeDirect();
      userRepo.findOne.mockResolvedValue(null);

      await svc.requestEmailVerificationByEmail('nobody@example.com');

      expect(mail.sendEmailVerification).not.toHaveBeenCalled();
    });
  });

  describe('register side-effects', () => {
    it('sends the verification email and emits account.welcome', async () => {
      const notifications = { emit: jest.fn().mockResolvedValue(undefined) };
      const { svc, userRepo, jwt, mail } = makeDirect({ notifications });

      const savedUser: any = {
        id: 'user-123',
        email: 'new@example.com',
        firstName: 'New',
        lastName: 'User',
        isVerified: false,
        verifiedAt: null,
        tokenVersion: 0,
      };
      userRepo.manager.transaction.mockImplementation(async (cb: any) =>
        cb({
          create: (_c: any, d: any) => d,
          save: async (c: any, e: any) => {
            const name = c?.name ?? '';
            if (name === 'User') return savedUser;
            if (name === 'Organization') return { id: 'org-123', ...e };
            return e;
          },
        }),
      );
      userRepo.findOne
        .mockResolvedValueOnce(null) // duplicate-email check
        .mockResolvedValueOnce(savedUser) // verification lookup
        .mockResolvedValueOnce({
          ...savedUser,
          organizationMemberships: [],
          hasPermissionInOrganization: jest.fn().mockReturnValue(true),
        }); // generateTokens

      await svc.register({
        email: 'new@example.com',
        password: 'Password123!',
        firstName: 'New',
        lastName: 'User',
        organizationName: 'NewOrg',
      } as any);
      await new Promise((r) => setImmediate(r));

      expect(mail.sendEmailVerification).toHaveBeenCalledWith('new@example.com', 'signed-token', 'New');
      expect(notifications.emit).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'account.welcome',
          organizationId: 'org-123',
          userIds: ['user-123'],
          email: expect.objectContaining({ template: 'account.welcome' }),
        }),
      );
      expect(jwt.sign).toHaveBeenCalled();
    });
  });
});

  // Email changes (password, verification reset, both mailboxes told, the
  // normalizedEmail move and the taken-address refusal) are covered
  // against a truthful user table in __tests__/email-change-requires-reauth.spec.ts.
});