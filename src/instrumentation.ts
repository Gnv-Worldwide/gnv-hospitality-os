export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const g = globalThis as unknown as { __hosSchedulerStarted?: boolean };
    if (g.__hosSchedulerStarted) return;
    g.__hosSchedulerStarted = true;

    const { getDb } = await import('@/lib/db/client');
    const { runAutoShiftClosingSweep } = await import('@/lib/domain/shifts');
    const { runSubscriptionLifecycleSweep } = await import('@/lib/saas/maintenance');

    // Run once at boot and every 60 seconds independently of any browser
    try {
      const db = await getDb();
      await runAutoShiftClosingSweep(db);
      await runSubscriptionLifecycleSweep(db);
    } catch (err) {
      console.error('[Scheduler] Initial sweep failed:', err);
    }

    const timer = setInterval(async () => {
      try {
        const db = await getDb();
        await runAutoShiftClosingSweep(db);
        await runSubscriptionLifecycleSweep(db);
      } catch (err) {
        console.error('[Scheduler] Periodic sweep failed:', err);
      }
    }, 60_000);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }
}
