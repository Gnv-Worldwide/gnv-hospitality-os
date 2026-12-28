import { describe, expect, it } from 'vitest';
import type { DbClient } from '@/lib/db/client';
import {
  ensureDefaultEmailTemplates,
  executeEmailCampaign,
  getPlatformEmailSettings,
  listBusinessEmailDirectory,
  processEmailWebhookEvent,
  refreshCampaignCounters,
  retryFailedEmailLogs,
  runEmailCentreSweep,
  sendSingleLoggedEmail,
  syncBusinessEmailDirectory,
} from '@/lib/email/centre';

const tenantDb: DbClient = {
  dialect: 'postgres',
  rlsContext: 'tenant',
  prepare() {
    throw new Error('Unexpected direct query using tenant context.');
  },
  async exec() {},
};

describe('Email centre transaction context', () => {
  const platformOnlyOperations: Array<[string, () => Promise<unknown>]> = [
    ['platform settings', () => getPlatformEmailSettings(tenantDb)],
    ['template initialization', () => ensureDefaultEmailTemplates(tenantDb)],
    ['global email directory sync', () => syncBusinessEmailDirectory(tenantDb)],
    ['email directory', () => listBusinessEmailDirectory(tenantDb)],
    ['campaign counters', () => refreshCampaignCounters(tenantDb, 'campaign-1')],
    ['campaign execution', () => executeEmailCampaign(tenantDb, 'campaign-1', { userId: 'admin-1', fullName: 'Admin' })],
    ['failed email retries', () => retryFailedEmailLogs(tenantDb, {}, { userId: 'admin-1', fullName: 'Admin' })],
    ['webhook processing', () =>
      processEmailWebhookEvent(tenantDb, {
        provider: 'resend',
        eventType: 'email.delivered',
        payload: {},
      })],
    ['scheduled campaign sweep', () => runEmailCentreSweep(tenantDb)],
  ];

  it.each(platformOnlyOperations)('%s rejects tenant context before querying', async (_label, operation) => {
    await expect(operation()).rejects.toMatchObject({ code: 'PLATFORM_CONTEXT_REQUIRED' });
  });

  it('rejects customer and rider contexts before sending or persisting email logs', async () => {
    const customerDb: DbClient = { ...tenantDb, rlsContext: 'customer' };
    const riderDb: DbClient = { ...tenantDb, rlsContext: 'rider' };
    const params = {
      logId: 'log-1',
      to: 'verified@example.test',
      subject: 'Test',
      html: '<p>Test</p>',
      text: 'Test',
    };

    await expect(sendSingleLoggedEmail(customerDb, params)).rejects.toMatchObject({ code: 'EMAIL_CONTEXT_REQUIRED' });
    await expect(sendSingleLoggedEmail(riderDb, params)).rejects.toMatchObject({ code: 'EMAIL_CONTEXT_REQUIRED' });
  });
});
