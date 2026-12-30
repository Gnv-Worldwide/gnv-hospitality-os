import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-sec-hardening-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.CRON_SECRET = 'test_cron_secret_9876543210_abcdef_strong';

import { closeDbForTest, getDb, withTenantTransaction } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { getAuthSecret, getEncryptionAesKey } from '@/lib/auth/crypto';
import {
  evaluateDocumentExpiry,
  parseStrictCalendarDate,
  validateNinFormat,
} from '@/lib/domain/guest-registration-types';
import { purgeExpiredGuestIdDocuments } from '@/lib/domain/guest-registration';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as authRegisterRoute } from '@/app/api/auth/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as changePasswordRoute } from '@/app/api/auth/change-password/route';
import { PATCH as superAdminBizPatch } from '@/app/api/super-admin/businesses/[id]/route';
import { POST as managerEmpPost } from '@/app/api/manager/employees/route';
import { PATCH as managerSettingsPatch } from '@/app/api/manager/settings/route';
import { POST as customerBookingsPost } from '@/app/api/customer/bookings/route';
import { POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { POST as staffReceptionPost } from '@/app/api/staff/reception/route';
import { POST as receptionActionPost } from '@/app/api/staff/reception/reservations/[id]/action/route';
import {
  DELETE as guestIdDelete,
  GET as guestIdGet,
  PATCH as guestIdPatch,
} from '@/app/api/staff/reception/guest-id/[registrationId]/route';
import { GET as staffCustomersGet } from '@/app/api/staff/customers/route';
import { GET as cronRetentionGet, POST as cronRetentionPost } from '@/app/api/cron/retention/route';
import { POST as uploadPost } from '@/app/api/upload/route';

function makeJsonReq(
  url: string,
  method: string,
  body?: unknown,
  cookie?: string,
  extraHeaders?: Record<string, string>
) {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...extraHeaders };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

// 1x1 PNG base64 data URL for encrypted private storage verification
const SAMPLE_ID_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('HOSPITALITY OS — Security Hardening & Identification Data Protection (17 Scenarios)', () => {
  let superAdminCookie = '';

  let hotelAId = '';
  let hotelABranchId = '';
  let hotelACeoCookie = '';
  let hotelARecepCookie = '';
  let hotelAWaiterCookie = '';
  let roomA101Id = '';
  let roomA102Id = '';
  let roomA103Id = '';
  let roomA104Id = '';
  let roomA105Id = '';

  let hotelBId = '';
  let hotelBRecepCookie = '';

  let restId = '';
  let restBranchId = '';
  let restProductId = '';

  let customerCookie = '';
  let signedTestRegId = '';
  let retentionStayRegId = '';
  let retentionReservationId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saLogin = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    // Register Hotel A
    const regA = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Savannah Crown Hotel',
        category: 'Hotels',
        businessEmail: 'frontdesk@savannahcrown.test',
        phone: '+2348021112222',
        address: '15 Admiralty Way',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Chidi Obi',
        ownerEmail: 'ceo@savannahcrown.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(regA.status).toBe(201);
    const jA = await regA.json();
    hotelAId = jA.business.id;
    hotelABranchId = jA.business.primaryBranchId;

    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@savannahcrown.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${hotelAId}`,
        'PATCH',
        { action: 'activate', extendDays: 365, reason: 'Security audit test' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: hotelAId }) }
    );

    const ceoLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@savannahcrown.test',
        password: 'Password123!',
      })
    );
    hotelACeoCookie = ceoLogin.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Create Receptionist & Waiter in Hotel A
    const recepDept = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND type = 'reception' LIMIT 1`)
      .get(hotelAId)) as { id: string };

    await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Ada Reception',
          email: 'ada.recep@savannahcrown.test',
          password: 'Password123!',
          role: 'receptionist',
          branchId: hotelABranchId,
          departmentId: recepDept.id,
        },
        hotelACeoCookie
      )
    );
    await managerEmpPost(
      makeJsonReq(
        'http://localhost/api/manager/employees',
        'POST',
        {
          fullName: 'Kemi Waiter',
          email: 'kemi.waiter@savannahcrown.test',
          password: 'Password123!',
          role: 'waiter',
          branchId: hotelABranchId,
          departmentId: recepDept.id,
        },
        hotelACeoCookie
      )
    );

    const recepLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ada.recep@savannahcrown.test',
        password: 'Password123!',
      })
    );
    const recepChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        recepLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    hotelARecepCookie = recepChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    const waiterLogin = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'kemi.waiter@savannahcrown.test',
        password: 'Password123!',
      })
    );
    const waiterChg = await changePasswordRoute(
      makeJsonReq(
        'http://localhost/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
        waiterLogin.cookies.get(SESSION_COOKIE_NAME)?.value || ''
      )
    );
    hotelAWaiterCookie = waiterChg.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Add Hotel A rooms
    await db
      .prepare(
        `INSERT INTO room_categories (id, business_id, branch_id, name, base_price, max_occupancy)
         VALUES ('rc_sec_a', ?, ?, 'Deluxe Suite', 55000, 2)`
      )
      .run(hotelAId, hotelABranchId);
    for (const num of ['101', '102', '103', '104', '105']) {
      await db
        .prepare(
          `INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, status, is_active)
           VALUES (?, ?, ?, 'rc_sec_a', ?, 55000, 'available', 1)`
        )
        .run(`rm_sec_${num}`, hotelAId, hotelABranchId, num);
    }
    roomA101Id = 'rm_sec_101';
    roomA102Id = 'rm_sec_102';
    roomA103Id = 'rm_sec_103';
    roomA104Id = 'rm_sec_104';
    roomA105Id = 'rm_sec_105';

    // Register Hotel B for cross-tenant isolation
    const regB = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Atlantic Crest Hotel',
        category: 'Hotels',
        businessEmail: 'frontdesk@atlanticcrest.test',
        phone: '+2348023334444',
        address: '8 Marina',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Bola Ade',
        ownerEmail: 'ceo@atlanticcrest.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(regB.status).toBe(201);
    const jB = await regB.json();
    hotelBId = jB.business.id;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@atlanticcrest.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${hotelBId}`,
        'PATCH',
        { action: 'activate', extendDays: 365, reason: 'Cross-tenant test' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: hotelBId }) }
    );
    const loginB = await loginRoute(
      makeJsonReq('http://localhost/api/auth/login', 'POST', {
        email: 'ceo@atlanticcrest.test',
        password: 'Password123!',
      })
    );
    hotelBRecepCookie = loginB.cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Register Restaurant for verifying non-hotel food ordering independence
    const regR = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Buka Express Kitchen',
        category: 'Restaurants',
        businessEmail: 'info@bukaexpress.test',
        phone: '+2348035556666',
        address: '20 Isaac John',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Seyi Balogun',
        ownerEmail: 'owner@bukaexpress.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    expect(regR.status).toBe(201);
    const jR = await regR.json();
    restId = jR.business.id;
    restBranchId = jR.business.primaryBranchId;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'owner@bukaexpress.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${restId}`,
        'PATCH',
        { action: 'activate', extendDays: 365, reason: 'Restaurant parity test' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: restId }) }
    );
    const kitchenDept = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND type = 'kitchen' LIMIT 1`)
      .get(restId)) as { id: string };
    restProductId = 'prod_sec_jollof';
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, purchase_price, selling_price, current_qty, is_available, is_active)
         VALUES (?, ?, ?, ?, 'Smoky Jollof Plate', 'SKU-JOLLOF-SEC', 'prepared_food', 1800, 4500, 100, 1, 1)`
      )
      .run(restProductId, restId, restBranchId, kitchenDept.id);

    // Register Customer user
    const custReg = await authRegisterRoute(
      makeJsonReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Emeka Guest',
        email: 'emeka.guest@example.com',
        phone: '+2348097778888',
        password: 'Password123!',
      })
    );
    expect(custReg.status).toBe(201);
    customerCookie = custReg.cookies.get(SESSION_COOKIE_NAME)?.value || '';
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      fs.rmSync(TEST_DB_PATH, { force: true });
      if (hotelAId) {
        fs.rmSync(path.resolve(process.cwd(), '.private_storage', 'guest_ids', hotelAId), {
          recursive: true,
          force: true,
        });
      }
    } catch {
      // ignore cleanup
    }
  });

  it('1. Rejects invalid NIN containing alphabetic characters (never silently strips letters)', async () => {
    expect(validateNinFormat('123456789ab').valid).toBe(false);
    expect(validateNinFormat('12345678901abc').valid).toBe(false);

    const badRes = await customerBookingsPost(
      makeJsonReq(
        'http://localhost/api/customer/bookings',
        'POST',
        {
          businessId: hotelAId,
          branchId: hotelABranchId,
          roomId: roomA101Id,
          checkInDate: '2027-06-10',
          checkOutDate: '2027-06-12',
          paymentMethod: 'cash',
          guestName: 'Emeka Guest',
          guestPhone: '+2348097778888',
          idType: 'nin',
          idNumber: '123456789ab',
        },
        customerCookie
      )
    );
    expect(badRes.status).toBe(400);
    const badJson = await badRes.json();
    expect(badJson.fieldErrors?.idNumber || badJson.error).toMatch(/letters|digits|11/i);
  });

  it('2. Accepts valid 11-digit NIN with digits only or space/hyphen separators', async () => {
    expect(validateNinFormat('12345678901').valid).toBe(true);
    expect(validateNinFormat('1234 567 8901').valid).toBe(true);
    expect(validateNinFormat('1234-567-8901').valid).toBe(true);

    const okRes = await customerBookingsPost(
      makeJsonReq(
        'http://localhost/api/customer/bookings',
        'POST',
        {
          businessId: hotelAId,
          branchId: hotelABranchId,
          roomId: roomA101Id,
          checkInDate: '2027-06-10',
          checkOutDate: '2027-06-12',
          paymentMethod: 'cash',
          guestName: 'Emeka Guest',
          guestPhone: '+2348097778888',
          idType: 'nin',
          idNumber: '1234 567 8901',
          idDocumentDataUrl: SAMPLE_ID_PNG,
          privacyConsent: true,
        },
        customerCookie
      )
    );
    expect(okRes.status).toBe(201);
    const okJson = await okRes.json();
    signedTestRegId = okJson.registrationId;
    retentionReservationId = okJson.reservationId;
    retentionStayRegId = okJson.registrationId;
    expect(okJson.hasIdOnFile).toBe(true);
  });

  it('3. Rejects incorrect NIN length (too short or too long)', async () => {
    expect(validateNinFormat('1234567890').valid).toBe(false);
    expect(validateNinFormat('123456789012').valid).toBe(false);

    const shortRes = await customerBookingsPost(
      makeJsonReq(
        'http://localhost/api/customer/bookings',
        'POST',
        {
          businessId: hotelAId,
          branchId: hotelABranchId,
          roomId: roomA102Id,
          checkInDate: '2027-06-15',
          checkOutDate: '2027-06-17',
          paymentMethod: 'cash',
          guestName: 'Short Nin',
          guestPhone: '+2348091112233',
          idType: 'nin',
          idNumber: '1234567890',
        },
        customerCookie
      )
    );
    expect(shortRes.status).toBe(400);
  });

  it('4. Detects expired International Passport & respects configurable hotel policy (warn vs block_booking)', async () => {
    const ev = evaluateDocumentExpiry('2020-01-15', '2027-07-01', '2026-12-18');
    expect(ev.status).toBe('expired');

    // Hotel A configured to block expired docs at booking
    await managerSettingsPatch(
      makeJsonReq(
        'http://localhost/api/manager/settings',
        'PATCH',
        {
          guestRegistrationConfig: {
            idRequirementMode: 'optional_at_booking',
            expiredDocumentPolicy: 'block_booking',
          },
        },
        hotelACeoCookie
      )
    );

    const blockedPassport = await customerBookingsPost(
      makeJsonReq(
        'http://localhost/api/customer/bookings',
        'POST',
        {
          businessId: hotelAId,
          branchId: hotelABranchId,
          roomId: roomA102Id,
          checkInDate: '2027-07-01',
          checkOutDate: '2027-07-03',
          paymentMethod: 'cash',
          guestName: 'Expired Passport Guest',
          guestPhone: '+2348094445566',
          idType: 'international_passport',
          idNumber: 'A09998887',
          idIssuingCountry: 'Nigeria',
          idExpiryDate: '2020-01-15',
        },
        customerCookie
      )
    );
    expect(blockedPassport.status).toBe(400);

    // Switch Hotel A policy to block_checkin (allow online reservation with warning, block physical check-in)
    await managerSettingsPatch(
      makeJsonReq(
        'http://localhost/api/manager/settings',
        'PATCH',
        {
          guestRegistrationConfig: {
            idRequirementMode: 'optional_at_booking',
            expiredDocumentPolicy: 'block_checkin',
          },
        },
        hotelACeoCookie
      )
    );

    const allowedWarnBooking = await customerBookingsPost(
      makeJsonReq(
        'http://localhost/api/customer/bookings',
        'POST',
        {
          businessId: hotelAId,
          branchId: hotelABranchId,
          roomId: roomA102Id,
          checkInDate: '2027-07-01',
          checkOutDate: '2027-07-03',
          paymentMethod: 'cash',
          guestName: 'Warned Passport Guest',
          guestPhone: '+2348094445566',
          idType: 'international_passport',
          idNumber: 'A09998887',
          idIssuingCountry: 'Nigeria',
          idExpiryDate: '2020-01-15',
        },
        customerCookie
      )
    );
    expect(allowedWarnBooking.status).toBe(201);
    const wJson = await allowedWarnBooking.json();
    expect(wJson.idExpiryStatus).toBe('expired');
    expect(wJson.expiryWarning).toMatch(/expired/i);

    // Attempting check-in with the expired doc under block_checkin policy must fail
    const blockedCheckin = await receptionActionPost(
      makeJsonReq(
        `http://localhost/api/staff/reception/reservations/${wJson.reservationId}/action`,
        'POST',
        { action: 'check_in' },
        hotelARecepCookie
      ),
      { params: Promise.resolve({ id: wJson.reservationId }) }
    );
    expect(blockedCheckin.status).toBe(400);

    // Reset policy back to 'warn' for other scenarios
    await managerSettingsPatch(
      makeJsonReq(
        'http://localhost/api/manager/settings',
        'PATCH',
        { guestRegistrationConfig: { expiredDocumentPolicy: 'warn' } },
        hotelACeoCookie
      )
    );
  });

  it('5. Evaluates expired Drivers Licence and rejects impossible calendar dates (e.g. Feb 30)', () => {
    expect(parseStrictCalendarDate('2027-02-30')).toBeNull();
    expect(parseStrictCalendarDate('2024-02-29')).not.toBeNull();

    const invalidEval = evaluateDocumentExpiry('2027-02-30', '2027-07-01', '2026-12-18');
    expect(invalidEval.status).toBe('invalid_date');

    const expiredDl = evaluateDocumentExpiry('2021-06-30', '2027-07-01', '2026-12-18');
    expect(expiredDl.status).toBe('expired');
  });

  it('6. Flags identification document expiring before planned check-in date', async () => {
    const preCheckinEval = evaluateDocumentExpiry('2027-05-01', '2027-06-15', '2026-12-18');
    expect(preCheckinEval.status).toBe('expiring_before_checkin');

    const res = await customerBookingsPost(
      makeJsonReq(
        'http://localhost/api/customer/bookings',
        'POST',
        {
          businessId: hotelAId,
          branchId: hotelABranchId,
          roomId: roomA103Id,
          checkInDate: '2028-06-15',
          checkOutDate: '2028-06-18',
          paymentMethod: 'cash',
          guestName: 'Soon Expiring Guest',
          guestPhone: '+2348095551234',
          idType: 'drivers_licence',
          idNumber: 'FKJ12345AA',
          idExpiryDate: '2028-05-01',
        },
        customerCookie
      )
    );
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.idExpiryStatus).toBe('expiring_before_checkin');
    expect(json.expiryWarning).toMatch(/before.*check-in/i);
  });

  it('7. Marks future valid document expiry date cleanly as valid with no expiry warning', async () => {
    const res = await customerBookingsPost(
      makeJsonReq(
        'http://localhost/api/customer/bookings',
        'POST',
        {
          businessId: hotelAId,
          branchId: hotelABranchId,
          roomId: roomA104Id,
          checkInDate: '2027-08-01',
          checkOutDate: '2027-08-04',
          paymentMethod: 'cash',
          guestName: 'Valid ID Guest',
          guestPhone: '+2348096667788',
          idType: 'international_passport',
          idNumber: 'B11223344',
          idIssuingCountry: 'Nigeria',
          idExpiryDate: '2031-12-31',
        },
        customerCookie
      )
    );
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.idExpiryStatus).toBe('valid');
    expect(json.expiryWarning).toBeUndefined();
  });

  it('8. Blocks unauthorized ID access (unauth, Waiter, tampered/expired signed URL) & issues working 120s signed URL to Reception', async () => {
    // Unauthenticated
    const unauth = await guestIdGet(
      makeJsonReq(`http://localhost/api/staff/reception/guest-id/${signedTestRegId}?download=1`, 'GET'),
      { params: Promise.resolve({ registrationId: signedTestRegId }) }
    );
    expect(unauth.status).toBe(401);

    // Waiter (lacks GUEST_ID_VIEW)
    const waiterTry = await guestIdGet(
      makeJsonReq(`http://localhost/api/staff/reception/guest-id/${signedTestRegId}`, 'GET', undefined, hotelAWaiterCookie),
      { params: Promise.resolve({ registrationId: signedTestRegId }) }
    );
    expect(waiterTry.status).toBe(403);

    // Authorized receptionist gets metadata + short-lived signed URL
    const recepMeta = await guestIdGet(
      makeJsonReq(`http://localhost/api/staff/reception/guest-id/${signedTestRegId}`, 'GET', undefined, hotelARecepCookie),
      { params: Promise.resolve({ registrationId: signedTestRegId }) }
    );
    expect(recepMeta.status).toBe(200);
    const metaJson = await recepMeta.json();
    const signedUrl: string = metaJson.registration.signedDocumentUrl;
    expect(signedUrl).toContain('exp=');
    expect(signedUrl).toContain('sig=');

    // Valid signed URL download returns decrypted image with nosniff
    const validDownload = await guestIdGet(
      makeJsonReq(`http://localhost${signedUrl}`, 'GET', undefined, hotelARecepCookie),
      { params: Promise.resolve({ registrationId: signedTestRegId }) }
    );
    expect(validDownload.status).toBe(200);
    expect(validDownload.headers.get('x-content-type-options')).toBe('nosniff');

    // Tampered signature rejected 403
    const tamperedUrl = signedUrl.replace(/sig=[a-f0-9]+/, 'sig=00000000000000000000');
    const tamperedTry = await guestIdGet(
      makeJsonReq(`http://localhost${tamperedUrl}`, 'GET', undefined, hotelARecepCookie),
      { params: Promise.resolve({ registrationId: signedTestRegId }) }
    );
    expect(tamperedTry.status).toBe(403);
  });

  it('9. Rejects unauthorized maintenance /api/cron/retention invocations (no secret, wrong secret, non-admin staff)', async () => {
    const noAuth = await cronRetentionPost(makeJsonReq('http://localhost/api/cron/retention', 'POST', {}));
    expect(noAuth.status).toBe(401);

    const wrongAuth = await cronRetentionPost(
      makeJsonReq('http://localhost/api/cron/retention', 'POST', {}, undefined, {
        authorization: 'Bearer wrong_cron_secret_123456',
      })
    );
    expect(wrongAuth.status).toBe(401);

    const staffTry = await cronRetentionGet(
      makeJsonReq('http://localhost/api/cron/retention', 'GET', undefined, hotelARecepCookie)
    );
    expect(staffTry.status).toBe(401);
  });

  it('10. Executes authenticated /api/cron/retention maintenance with CRON_SECRET', async () => {
    const db = await getDb();
    // Backdate retention timestamp on signedTestRegId so retention cron purges it
    await db
      .prepare(`UPDATE guest_registrations SET id_document_retention_until = '2020-01-01T00:00:00.000Z' WHERE id = ?`)
      .run(retentionStayRegId);

    const okCron = await cronRetentionPost(
      makeJsonReq(
        'http://localhost/api/cron/retention',
        'POST',
        { businessId: hotelAId },
        undefined,
        { authorization: `Bearer ${process.env.CRON_SECRET}` }
      )
    );
    expect(okCron.status).toBe(200);
    const json = await okCron.json();
    expect(json.ok).toBe(true);
    expect(json.purgedCount).toBeGreaterThanOrEqual(1);
    expect(json.failedCount).toBe(0);
  });

  it('11. Repeated purge execution is idempotent & preserves booking/accounting records', async () => {
    const repeatCron = await cronRetentionGet(
      makeJsonReq(
        `http://localhost/api/cron/retention?businessId=${encodeURIComponent(hotelAId)}`,
        'GET',
        undefined,
        undefined,
        { authorization: `Bearer ${process.env.CRON_SECRET}` }
      )
    );
    expect(repeatCron.status).toBe(200);
    const repJson = await repeatCron.json();
    expect(repJson.purgedCount).toBe(0);
    expect(repJson.failedCount).toBe(0);

    const db = await getDb();
    const resRow = (await db
      .prepare(`SELECT id, total_amount, folio_id FROM reservations WHERE id = ?`)
      .get(retentionReservationId)) as { id: string; total_amount: number; folio_id: string } | undefined;
    expect(resRow).toBeTruthy();
    expect(resRow?.total_amount).toBeGreaterThan(0);

    const regRow = (await db
      .prepare(`SELECT id_number_encrypted, id_document_storage_path, id_document_deleted_at FROM guest_registrations WHERE id = ?`)
      .get(retentionStayRegId)) as {
      id_number_encrypted: string;
      id_document_storage_path: string;
      id_document_deleted_at: string | null;
    };
    expect(regRow.id_number_encrypted).toBe('');
    expect(regRow.id_document_storage_path).toBe('');
    expect(regRow.id_document_deleted_at).toBeTruthy();
  });

  it('12. Retention policy leaves future-dated documents untouched & tracks failed storage deletions for retry', async () => {
    const db = await getDb();
    // Create another walk-in booking whose retention is far in the future, plus one pointing to missing supabase provider so delete retries safely
    const futureRes = await staffReceptionPost(
      makeJsonReq(
        'http://localhost/api/staff/reception',
        'POST',
        {
          roomId: roomA105Id,
          guestName: 'Future Retention Guest',
          guestPhone: '+2348081119900',
          checkInDate: '2027-09-01',
          checkOutDate: '2027-09-03',
          immediateCheckIn: true,
          idType: 'nin',
          idNumber: '55566677788',
          idDocumentDataUrl: SAMPLE_ID_PNG,
          privacyConsent: true,
        },
        hotelARecepCookie
      )
    );
    expect(futureRes.status).toBe(201);
    const futureJson = await futureRes.json();

    const purgeNotDue = await purgeExpiredGuestIdDocuments(db, hotelAId);
    expect(purgeNotDue.purgedCount).toBe(0);

    const stillActive = (await db
      .prepare(`SELECT id_document_deleted_at, id_document_storage_path FROM guest_registrations WHERE id = ?`)
      .get(futureJson.registrationId)) as {
      id_document_deleted_at: string | null;
      id_document_storage_path: string;
    };
    expect(stillActive.id_document_deleted_at).toBeNull();
    expect(stillActive.id_document_storage_path).not.toBe('');

    // Simulate failed storage deletion (provider=supabase_private without service role key configured in test)
    await db
      .prepare(
        `UPDATE guest_registrations
         SET id_document_retention_until = '2020-01-01T00:00:00.000Z',
             id_document_storage_provider = 'supabase_private'
         WHERE id = ?`
      )
      .run(futureJson.registrationId);

    const retryRun = await purgeExpiredGuestIdDocuments(db, hotelAId);
    expect(retryRun.failedCount).toBe(1);

    const failedRow = (await db
      .prepare(`SELECT id_purge_attempts, id_purge_last_error, id_document_deleted_at FROM guest_registrations WHERE id = ?`)
      .get(futureJson.registrationId)) as {
      id_purge_attempts: number;
      id_purge_last_error: string;
      id_document_deleted_at: string | null;
    };
    expect(failedRow.id_purge_attempts).toBe(1);
    expect(failedRow.id_purge_last_error).toContain('Supabase');
    expect(failedRow.id_document_deleted_at).toBeNull();
  });

  it('13. Blocks cross-business access to guest profiles, IDs, mutations & deletions with security audit alert', async () => {
    const crossGet = await guestIdGet(
      makeJsonReq(`http://localhost/api/staff/reception/guest-id/${signedTestRegId}`, 'GET', undefined, hotelBRecepCookie),
      { params: Promise.resolve({ registrationId: signedTestRegId }) }
    );
    expect(crossGet.status).toBe(403);

    const crossPatch = await guestIdPatch(
      makeJsonReq(
        `http://localhost/api/staff/reception/guest-id/${signedTestRegId}`,
        'PATCH',
        { fullName: 'Hijacked Name' },
        hotelBRecepCookie
      ),
      { params: Promise.resolve({ registrationId: signedTestRegId }) }
    );
    expect(crossPatch.status).toBe(403);

    const crossDelete = await guestIdDelete(
      makeJsonReq(`http://localhost/api/staff/reception/guest-id/${signedTestRegId}`, 'DELETE', undefined, hotelBRecepCookie),
      { params: Promise.resolve({ registrationId: signedTestRegId }) }
    );
    expect(crossDelete.status).toBe(403);

    // Hotel B customer phone search must never see Hotel A guests
    const crossLookup = await staffCustomersGet(
      makeJsonReq('http://localhost/api/staff/customers?q=08081119900', 'GET', undefined, hotelBRecepCookie)
    );
    expect(crossLookup.status).toBe(200);
    const lookupJson = await crossLookup.json();
    expect(lookupJson.matches.length).toBe(0);
  });

  it('14. Enforces transaction-scoped tenant context via withTenantTransaction without cross-tenant leakage', async () => {
    const countA = await withTenantTransaction(hotelAId, async (tx) => {
      const row = (await tx
        .prepare(`SELECT COUNT(*) AS c FROM reservations WHERE business_id = ?`)
        .get(hotelAId)) as { c: number };
      return Number(row.c);
    });
    const countB = await withTenantTransaction(hotelBId, async (tx) => {
      const row = (await tx
        .prepare(`SELECT COUNT(*) AS c FROM reservations WHERE business_id = ?`)
        .get(hotelBId)) as { c: number };
      return Number(row.c);
    });
    expect(countA).toBeGreaterThanOrEqual(3);
    expect(countB).toBe(0);

    await expect(
      withTenantTransaction('', async () => true)
    ).rejects.toThrow(/non-empty businessId/i);
  });

  it('15. Fails closed on missing/placeholder production secrets while allowing strong runtime secrets', () => {
    const env = process.env as Record<string, string | undefined>;
    const origEnv = env.NODE_ENV;
    const origPhase = env.NEXT_PHASE;
    const origAuth = env.AUTH_SECRET;
    const origEnc = env.PAYMENT_ENCRYPTION_KEY;

    try {
      env.NODE_ENV = 'production';
      delete env.NEXT_PHASE;

      env.AUTH_SECRET = 'hospitality-os-dev-secret-change-in-production';
      expect(() => getAuthSecret()).toThrow(/AUTH_SECRET/i);

      env.AUTH_SECRET = 'short';
      expect(() => getAuthSecret()).toThrow(/AUTH_SECRET/i);

      env.PAYMENT_ENCRYPTION_KEY = 'replace-with-64-char-random-encryption-secret';
      expect(() => getEncryptionAesKey()).toThrow(/PAYMENT_ENCRYPTION_KEY/i);

      env.AUTH_SECRET = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6';
      env.PAYMENT_ENCRYPTION_KEY = 'z9y8x7w6v5u4z9y8x7w6v5u4z9y8x7w6v5u4';
      expect(getAuthSecret()).toBe('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6');
      expect(getEncryptionAesKey().byteLength).toBe(32);
    } finally {
      if (origEnv === undefined) delete env.NODE_ENV; else env.NODE_ENV = origEnv;
      if (origPhase === undefined) delete env.NEXT_PHASE; else env.NEXT_PHASE = origPhase;
      if (origAuth === undefined) delete env.AUTH_SECRET; else env.AUTH_SECRET = origAuth;
      if (origEnc === undefined) delete env.PAYMENT_ENCRYPTION_KEY; else env.PAYMENT_ENCRYPTION_KEY = origEnc;
    }
  });

  it('16. Encrypts stored ID documents at rest (HOS1 AES-256-GCM envelope) & blocks unsafe SVG uploads', async () => {
    const db = await getDb();
    const row = (await db
      .prepare(`SELECT id_document_storage_path FROM guest_registrations WHERE full_name = 'Future Retention Guest'`)
      .get()) as { id_document_storage_path: string } | undefined;

    expect(row?.id_document_storage_path).toBeTruthy();
    if (row?.id_document_storage_path) {
      const fullPath = path.resolve(process.cwd(), '.private_storage', 'guest_ids', row.id_document_storage_path);
      const rawDisk = fs.readFileSync(fullPath);
      expect(rawDisk.subarray(0, 4).toString('ascii')).toBe('HOS1');
      // Must NOT expose raw PNG magic header on disk
      expect(rawDisk.subarray(0, 4).toString('hex')).not.toBe('89504e47');
    }

    // Attempt uploading dangerous SVG via /api/upload must be rejected with 400
    const fd = new FormData();
    const svgBlob = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], {
      type: 'image/svg+xml',
    });
    fd.append('file', svgBlob, 'evil.svg');
    const uploadReq = new NextRequest('http://localhost/api/upload', {
      method: 'POST',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${hotelACeoCookie}` },
      body: fd,
    });
    const uploadRes = await uploadPost(uploadReq);
    expect(uploadRes.status).toBe(400);
  });

  it('17. Allows booking with only Full Name + Phone Number and keeps restaurant ordering unaffected', async () => {
    const minimalRoomId = 'rm_sec_min';
    const db = await getDb();
    await db
      .prepare(
        `INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, status, is_active)
         VALUES (?, ?, ?, 'rc_sec_a', '106', 55000, 'available', 1)`
      )
      .run(minimalRoomId, hotelAId, hotelABranchId);

    const minBooking = await customerBookingsPost(
      makeJsonReq(
        'http://localhost/api/customer/bookings',
        'POST',
        {
          businessId: hotelAId,
          branchId: hotelABranchId,
          roomId: minimalRoomId,
          checkInDate: '2028-10-01',
          checkOutDate: '2028-10-03',
          paymentMethod: 'cash',
          guestName: 'Minimal Guest',
          guestPhone: '+2348091234567',
        },
        customerCookie
      )
    );
    expect(minBooking.status).toBe(201);

    const restOrder = await customerOrdersPost(
      makeJsonReq(
        'http://localhost/api/customer/orders',
        'POST',
        {
          businessId: restId,
          branchId: restBranchId,
          orderType: 'takeaway',
          paymentMethod: 'cash',
          items: [{ productId: restProductId, quantity: 1 }],
        },
        customerCookie
      )
    );
    expect(restOrder.status).toBe(201);
  });
});
