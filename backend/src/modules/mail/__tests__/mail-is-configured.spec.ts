import { Logger } from '@nestjs/common';

import { MailService } from '../mail.service';

/**
 * Sign-up asks the mail service whether a verification link can reach
 * anyone: with no provider, the first account on an empty install is
 * confirmed at creation instead (AuthService.register).
 */
describe('MailService.isConfigured', () => {
  const saved = process.env.RESEND_API_KEY;
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = saved;
    jest.restoreAllMocks();
  });

  it('is false with no RESEND_API_KEY', () => {
    delete process.env.RESEND_API_KEY;
    expect(new MailService().isConfigured()).toBe(false);
  });

  it('is true with a RESEND_API_KEY', () => {
    process.env.RESEND_API_KEY = 're_test_key';
    expect(new MailService().isConfigured()).toBe(true);
  });
});
