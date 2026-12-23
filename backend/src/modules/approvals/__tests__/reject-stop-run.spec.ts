import { ValidationPipe } from '@nestjs/common';

import { ApprovalsController } from '../approvals.controller';

/**
 * Rejecting is two choices in the approval card: "Reject" (the agent is told
 * and carries on) and "Reject and stop run". The controller passes the
 * second through as `stopRun`, and only when it is exactly true.
 */
describe('POST /approvals/:id/reject: stopRun', () => {
  const req = { user: { id: 'u-ava', currentOrganizationId: 'org-1' } };
  const ID = '6f1c2a52-6c55-4a3e-9b6f-0b1f4c3c8e11';

  function controller() {
    const approvals = { reject: jest.fn(async (id: string) => ({ id, status: 'rejected' })) };
    return { ctl: new ApprovalsController(approvals as any), approvals };
  }

  it('a plain reject asks nothing of the run', async () => {
    const { ctl, approvals } = controller();
    await ctl.reject(req, ID, { decisionReason: 'Leave #26 to its own team' } as any);
    expect(approvals.reject).toHaveBeenCalledWith(ID, { decidedBy: 'u-ava', decisionReason: 'Leave #26 to its own team' }, { id: 'u-ava' }, 'org-1');
  });

  it('"Reject and stop run" passes stopRun through', async () => {
    const { ctl, approvals } = controller();
    await ctl.reject(req, ID, { decisionReason: 'Wrong PR', stopRun: true } as any);
    expect(approvals.reject).toHaveBeenCalledWith(ID, { decidedBy: 'u-ava', decisionReason: 'Wrong PR', stopRun: true }, { id: 'u-ava' }, 'org-1');
  });

  it('the body validates: stopRun must be a boolean, and is not stripped', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const type = Reflect.getMetadata('design:paramtypes', ApprovalsController.prototype, 'reject')[2];
    const ok = await pipe.transform({ decisionReason: 'no', stopRun: true }, { type: 'body', metatype: type });
    expect(ok).toMatchObject({ decisionReason: 'no', stopRun: true });
    await expect(pipe.transform({ stopRun: 'yes' }, { type: 'body', metatype: type })).rejects.toBeDefined();
  });
});
