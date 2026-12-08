import { PG_UNIQUE_VIOLATION, isUniqueViolation } from './unique-violation';

describe('isUniqueViolation', () => {
  it('is true for code 23505 on the error', () => {
    expect(PG_UNIQUE_VIOLATION).toBe('23505');
    expect(isUniqueViolation({ code: '23505' })).toBe(true);
  });

  it('is true when the code is only on driverError', () => {
    expect(isUniqueViolation({ driverError: { code: '23505' } })).toBe(true);
  });

  it('is false for another code', () => {
    expect(isUniqueViolation({ code: '23503' })).toBe(false);
    expect(isUniqueViolation({ driverError: { code: '23503' } })).toBe(false);
  });

  it('is false for null, undefined and a plain Error', () => {
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation(undefined)).toBe(false);
    expect(isUniqueViolation(new Error('boom'))).toBe(false);
  });

  it('is true when the constraint matches', () => {
    expect(isUniqueViolation({ code: '23505', constraint: 'UQ_user_email' }, 'UQ_user_email')).toBe(true);
  });

  it('is false when the constraint differs or is missing', () => {
    expect(isUniqueViolation({ code: '23505', constraint: 'UQ_other' }, 'UQ_user_email')).toBe(false);
    expect(isUniqueViolation({ code: '23505' }, 'UQ_user_email')).toBe(false);
  });

  it('reads the constraint from driverError', () => {
    const err = { code: '23505', driverError: { code: '23505', constraint: 'UQ_user_email' } };
    expect(isUniqueViolation(err, 'UQ_user_email')).toBe(true);
    expect(isUniqueViolation(err, 'UQ_other')).toBe(false);
  });

  it('is false for a matching constraint on another code', () => {
    expect(isUniqueViolation({ code: '23503', constraint: 'UQ_user_email' }, 'UQ_user_email')).toBe(false);
  });
});
