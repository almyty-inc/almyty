/**
 * Lifecycle queue names, in a file of their own: AuthModule enqueues the
 * welcome job and LifecycleModule depends on AuthService (verification
 * reminders), so the constants must not pull in either module's classes.
 */
export const LIFECYCLE_EMAIL_QUEUE = 'lifecycle-email';

/** Job names on the lifecycle queue. */
export const LIFECYCLE_WELCOME_JOB = 'welcome';
export const LIFECYCLE_NUDGE_SWEEP_JOB = 'nudge-sweep';
