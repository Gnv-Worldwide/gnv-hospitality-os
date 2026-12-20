export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const g = globalThis as unknown as { __hosSchedulerStarted?: boolean };
    if (g.__hosSchedulerStarted) return;
    g.__hosSchedulerStarted = true;

    const isProdRuntime =
      process.env.NODE_ENV === 'production' &&
      process.env.NEXT_PHASE !== 'phase-production-build';

    // Validate mandatory cryptographic secrets at server startup so production never runs on dev defaults.
    if (isProdRuntime) {
      const { getAuthSecret, getEncryptionAesKey } = await import('@/lib/auth/crypto');
      const { evaluateProductionReadiness } = await import('@/lib/config/production-readiness');
      getAuthSecret();
      getEncryptionAesKey();
      const readiness = evaluateProductionReadiness();
      if (!readiness.readyForProductionLaunch) {
        console.error(
          '[Startup Configuration Error] Production environment missing/invalid keys:',
          readiness.missingRequired.join(', ')
        );
      }
    }

    // Skip blocking DB sweeps and background timers on Vercel serverless cold starts
    // (Vercel Cron handles /api/cron/* on schedule; running sweeps inside register() delays cold requests).
    if (process.env.VERCEL) {
      return;
    }

    const { getDb } = await import('@/lib/db/client');
    const { runAutoShiftClosingSweep } = await import('@/lib/domain/shifts');
    const { runSubscriptionLifecycleSweep } = await import('@/lib/saas/maintenance');
    const { runMenuPublishingSweep } = await import('@/lib/menu/scheduler');
    const { runEmailCentreSweep } = await import('@/lib/email/centre');

    // Run once at boot and every 60 seconds independently of any browser
    try {
      const db = await getDb();
      await runAutoShiftClosingSweep(db);
      await runSubscriptionLifecycleSweep(db);
      await runMenuPublishingSweep(db);
      await runEmailCentreSweep(db);
    } catch (err) {
      console.error('[Scheduler] Initial sweep failed:', err);
    }

    const timer = setInterval(async () => {
      try {
        const db = await getDb();
        await runAutoShiftClosingSweep(db);
        await runSubscriptionLifecycleSweep(db);
        await runMenuPublishingSweep(db);
        await runEmailCentreSweep(db);
      } catch (err) {
        console.error('[Scheduler] Periodic sweep failed:', err);
      }
    }, 60_000);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }
}
