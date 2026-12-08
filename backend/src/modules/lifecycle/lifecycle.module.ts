import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';

import { User } from '../../entities/user.entity';
import { UserOrganization } from '../../entities/user-organization.entity';
import { Agent } from '../../entities/agent.entity';
import { LlmProvider } from '../../entities/llm-provider.entity';
import { AuditLog } from '../../entities/audit-log.entity';
import { OnboardingModule } from '../onboarding/onboarding.module';
import { AuthModule } from '../auth/auth.module';
import { LlmProvidersModule } from '../llm-providers/llm-providers.module';

import { LifecycleEmailService } from './lifecycle-email.service';
import { LifecycleController } from './lifecycle.controller';
import { LifecycleEmailProcessor, LIFECYCLE_EMAIL_QUEUE } from './lifecycle-email.processor';
import { jwtSecretOrDevFallback } from '../auth/dev-jwt-secret';

/**
 * New-signup activation lifecycle emails (welcome + up to 3 nudges, and
 * two confirm-your-email reminders for unverified signups).
 *
 * MailService is provided by the @Global MailModule, so it does not need
 * importing here. OnboardingService comes from OnboardingModule (which
 * exports it). AuthService (AuthModule) mints the reminder's verification
 * link, so it goes through the one verify flow. The JwtModule below is a
 * self-contained instance used only to sign/verify the unsubscribe token,
 * signed and verified in the same process, with no expiry so unsubscribe
 * links never rot.
 */
@Module({
  imports: [
    // AuditLog: whether the workspace tried to add a provider of its own.
    TypeOrmModule.forFeature([User, UserOrganization, Agent, LlmProvider, AuditLog]),
    OnboardingModule,
    AuthModule,
    // StarterModelService: whether a workspace runs on the starter allowance.
    LlmProvidersModule,
    BullModule.registerQueue({ name: LIFECYCLE_EMAIL_QUEUE }),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const secret = jwtSecretOrDevFallback(config.get<string>('JWT_SECRET'), 'LifecycleModule');
        return {
          secret,
          // No expiresIn: an unsubscribe link should keep working forever.
          signOptions: { issuer: 'almyty', audience: 'almyty-api', algorithm: 'HS256' },
          verifyOptions: { issuer: 'almyty', audience: 'almyty-api', algorithms: ['HS256'] },
        };
      },
    }),
  ],
  controllers: [LifecycleController],
  providers: [LifecycleEmailService, LifecycleEmailProcessor],
  exports: [LifecycleEmailService],
})
export class LifecycleModule {}
