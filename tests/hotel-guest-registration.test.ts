import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-guest-reg-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;

import { closeDbForTest, getDb } from '@/lib/db/client';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as authRegisterRoute } from '@/app/api/auth/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { POST as changePasswordRoute } from '@/app/api/auth/change-password/route';
import { PATCH as superAdminBizPatch } from '@/app/api/super-admin/businesses/[id]/route';
import { POST as managerEmpPost } from '@/app/api/manager/employees/route';
import { PATCH as managerSettingsPatch } from '@/app/api/manager/settings/route';
import { GET as publicBusinessGet } from '@/app/api/public/businesses/[slug]/route';
import { GET as customerProfileGet, PATCH as customerProfilePatch } from '@/app/api/customer/profile/route';
import { GET as customerBookingsGet, POST as customerBookingsPost } from '@/app/api/customer/bookings/route';
import { POST as customerOrdersPost } from '@/app/api/customer/orders/route';
import { GET as staffReceptionGet, POST as staffReceptionPost } from '@/app/api/staff/reception/route';
import { POST as receptionActionPost } from '@/app/api/staff/reception/reservations/[id]/action/route';
import {
  DELETE as guestIdDelete,
  GET as guestIdGet,
  PATCH as guestIdPatch,
} from '@/app/api/staff/reception/guest-id/[registrationId]/route';
import { GET as staffCustomersGet } from '@/app/api/staff/customers/route';
import { purgeExpiredGuestIdDocuments } from '@/lib/domain/guest-registration';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

// 1x1 PNG base64 data URL for encrypted private ID image test
const SAMPLE_ID_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('HOSPITALITY OS — Hotel Booking Customer Information & Guest Registration (10 Scenarios)', () => {
  let superAdminCookie = '';

  let hotelAId = '';
  let hotelASlug = '';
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
  let hotelBBranchId = '';
  let hotelBRecepCookie = '';

  let restId = '';
  let restBranchId = '';
  let restProductId = '';

  let customerCookie = '';
  let savedRegId = '';

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saLogin = await loginPlatformAdminWithMfaInTest(
      'superadmin@gnvworldwide.com',
      'GnvSuperAdmin2027!'
    );
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    // 1. Register Hotel A (Primary hotel)
    const rA = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Zuma Heritage Hotel',
        category: 'Hotels',
        businessEmail: 'frontdesk@zumaheritage.test',
        phone: '+2348010001111',
        address: '10 Maitama Ave',
        city: 'Abuja',
        state: 'FCT',
        country: 'Nigeria',
        ownerName: 'Chinedu Zuma',
        ownerEmail: 'ceo@zumaheritage.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const jA = await rA.json();
    hotelAId = jA.business.id;
    hotelASlug = jA.business.slug;
    hotelABranchId = jA.business.primaryBranchId;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@zumaheritage.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(`http://localhost/api/super-admin/businesses/${hotelAId}`, 'PATCH', {
        action: 'activate',
        extendDays: 365,
        reason: 'Hotel A active',
      }, superAdminCookie),
      { params: Promise.resolve({ id: hotelAId }) }
    );
    hotelACeoCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo@zumaheritage.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // Create 5 hotel rooms & Reception + Waiter staff on Hotel A
    await db
      .prepare(`INSERT INTO room_categories (id, business_id, branch_id, name, base_price, max_occupancy) VALUES ('rc_zuma_std', ?, ?, 'Deluxe King', 55000, 2)`)
      .run(hotelAId, hotelABranchId);
    for (const [idx, num] of ['101', '102', '103', '104', '105'].entries()) {
      const rid = `rm_zuma_${num}`;
      await db
        .prepare(`INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, status) VALUES (?, ?, ?, 'rc_zuma_std', ?, 55000, 'available')`)
        .run(rid, hotelAId, hotelABranchId, num);
      if (idx === 0) roomA101Id = rid;
      if (idx === 1) roomA102Id = rid;
      if (idx === 2) roomA103Id = rid;
      if (idx === 3) roomA104Id = rid;
      if (idx === 4) roomA105Id = rid;
    }

    const recepDept = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND type = 'reception' LIMIT 1`)
      .get(hotelAId)) as { id: string };
    const kitchenDept = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND type = 'kitchen' LIMIT 1`)
      .get(hotelAId)) as { id: string };

    await managerEmpPost(
      makeJsonReq('http://localhost/api/manager/employees', 'POST', {
        fullName: 'Ngozi Reception',
        email: 'ngozi@zumaheritage.test',
        password: 'Password123!',
        role: 'receptionist',
        departmentId: recepDept.id,
        branchId: hotelABranchId,
      }, hotelACeoCookie)
    );
    const recepPreCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ngozi@zumaheritage.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';
    hotelARecepCookie =
      (
        await changePasswordRoute(
          makeJsonReq(
            'http://localhost/api/auth/change-password',
            'POST',
            { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
            recepPreCookie
          )
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    await managerEmpPost(
      makeJsonReq('http://localhost/api/manager/employees', 'POST', {
        fullName: 'Tunde Waiter',
        email: 'tunde@zumaheritage.test',
        password: 'Password123!',
        role: 'waiter',
        departmentId: kitchenDept.id,
        branchId: hotelABranchId,
      }, hotelACeoCookie)
    );
    const waiterPreCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'tunde@zumaheritage.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';
    hotelAWaiterCookie =
      (
        await changePasswordRoute(
          makeJsonReq(
            'http://localhost/api/auth/change-password',
            'POST',
            { currentPassword: 'Password123!', newPassword: 'ActivePassword123!', confirmPassword: 'ActivePassword123!' },
            waiterPreCookie
          )
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // 2. Register Hotel B (Rival hotel for strict tenant isolation)
    const rB = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Eko Pearl Hotel',
        category: 'Hotels',
        businessEmail: 'desk@ekopearl.test',
        phone: '+2348020002222',
        address: '4 Victoria Island',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Seyi Eko',
        ownerEmail: 'ceo@ekopearl.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const jB = await rB.json();
    hotelBId = jB.business.id;
    hotelBBranchId = jB.business.primaryBranchId;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo@ekopearl.test'`).run();
    await superAdminBizPatch(
      makeJsonReq(`http://localhost/api/super-admin/businesses/${hotelBId}`, 'PATCH', {
        action: 'activate',
        extendDays: 365,
        reason: 'Hotel B active',
      }, superAdminCookie),
      { params: Promise.resolve({ id: hotelBId }) }
    );
    hotelBRecepCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo@ekopearl.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';

    // 3. Register Restaurant-only business (verify non-hotel ordering never asks for hotel ID)
    const rRest = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Buka Express Bistro',
        category: 'Restaurants',
        businessEmail: 'orders@bukaexpress.test',
        phone: '+2348030003333',
        address: '22 Allen Avenue',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Bola Buka',
        ownerEmail: 'ceo@bukaexpress.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const jRest = await rRest.json();
    restId = jRest.business.id;
    restBranchId = jRest.business.primaryBranchId;
    const restKit = (await db
      .prepare(`SELECT id FROM departments WHERE business_id = ? AND type = 'kitchen' LIMIT 1`)
      .get(restId)) as { id: string };
    restProductId = 'prd_buka_jollof';
    await db
      .prepare(
        `INSERT INTO products (id, business_id, branch_id, department_id, name, sku, product_type, unit, selling_price, current_qty, is_available, is_active)
         VALUES (?, ?, ?, ?, 'Smoky Jollof Rice', 'JOL-01', 'prepared_food', 'plate', 4500, 100, 1, 1)`
      )
      .run(restProductId, restId, restBranchId, restKit.id);

    // 4. Register Customer Account
    const cReg = await authRegisterRoute(
      makeJsonReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Amaka Nwosu',
        email: 'amaka.guest@test.com',
        phone: '08031234567',
        password: 'Password123!',
      })
    );
    customerCookie = cReg.cookies.get(SESSION_COOKIE_NAME)?.value || '';
  });

  afterAll(async () => {
    await closeDbForTest();
    if (fs.existsSync(TEST_DB_PATH)) {
      fs.rmSync(TEST_DB_PATH, { force: true });
    }
  });

  it('1 & 2. Rejects hotel room booking when Full Name or Phone Number is missing or invalid', async () => {
    // 1. Missing guestName -> 400
    const missingName = await customerBookingsPost(
      makeJsonReq('http://localhost/api/customer/bookings', 'POST', {
        businessId: hotelAId,
        branchId: hotelABranchId,
        roomId: roomA101Id,
        checkInDate: '2027-01-10',
        checkOutDate: '2027-01-12',
        guestName: '',
        guestPhone: '+2348031234567',
        paymentMethod: 'cash',
      }, customerCookie)
    );
    expect(missingName.status).toBe(400);
    const missingNameJson = await missingName.json();
    expect(missingNameJson.fieldErrors?.fullName).toBeDefined();

    // 2a. Missing guestPhone -> 400
    const missingPhone = await customerBookingsPost(
      makeJsonReq('http://localhost/api/customer/bookings', 'POST', {
        businessId: hotelAId,
        branchId: hotelABranchId,
        roomId: roomA101Id,
        checkInDate: '2027-01-10',
        checkOutDate: '2027-01-12',
        guestName: 'Amaka Nwosu',
        guestPhone: '',
        paymentMethod: 'cash',
      }, customerCookie)
    );
    expect(missingPhone.status).toBe(400);
    expect((await missingPhone.json()).fieldErrors?.phone).toBeDefined();

    // 2b. Invalid short/alphabetic phone -> 400
    const badPhone = await customerBookingsPost(
      makeJsonReq('http://localhost/api/customer/bookings', 'POST', {
        businessId: hotelAId,
        branchId: hotelABranchId,
        roomId: roomA101Id,
        checkInDate: '2027-01-10',
        checkOutDate: '2027-01-12',
        guestName: 'Amaka Nwosu',
        guestPhone: 'abc-123',
        paymentMethod: 'cash',
      }, customerCookie)
    );
    expect(badPhone.status).toBe(400);
    expect((await badPhone.json()).fieldErrors?.phone).toBeDefined();

    // Reception walk-in missing phone also rejected
    const walkInMissingPhone = await staffReceptionPost(
      makeJsonReq('http://localhost/api/staff/reception', 'POST', {
        roomId: roomA101Id,
        guestName: 'Walk-in Without Phone',
        guestPhone: '',
        checkInDate: '2027-01-10',
        checkOutDate: '2027-01-11',
      }, hotelARecepCookie)
    );
    expect(walkInMissingPhone.status).toBe(400);
  });

  it('3, 4 & 5. Proceeds with Full Name + Nigerian or International Phone & optional fields omitted', async () => {
    // Nigerian local number "0803 123 4567" -> normalized to "+2348031234567", all optional fields omitted
    const resNg = await customerBookingsPost(
      makeJsonReq('http://localhost/api/customer/bookings', 'POST', {
        businessId: hotelAId,
        branchId: hotelABranchId,
        roomId: roomA101Id,
        checkInDate: '2027-01-10',
        checkOutDate: '2027-01-12',
        guestName: 'Amaka Nwosu',
        guestPhone: '0803 123 4567',
        paymentMethod: 'cash',
      }, customerCookie)
    );
    expect(resNg.status).toBe(201);
    const ngJson = await resNg.json();
    expect(ngJson.registrationId).toBeTruthy();
    expect(ngJson.hasIdOnFile).toBe(false);

    const db = await getDb();
    const regRow = (await db
      .prepare(`SELECT phone_normalized, id_number_encrypted FROM guest_registrations WHERE id = ?`)
      .get(ngJson.registrationId)) as { phone_normalized: string; id_number_encrypted: string };
    expect(regRow.phone_normalized).toBe('+2348031234567');
    expect(regRow.id_number_encrypted).toBe('');

    // International phone numbers (+44 7700 900077 & +1 (415) 555-0199)
    const resUk = await customerBookingsPost(
      makeJsonReq('http://localhost/api/customer/bookings', 'POST', {
        businessId: hotelAId,
        branchId: hotelABranchId,
        roomId: roomA102Id,
        checkInDate: '2027-01-12',
        checkOutDate: '2027-01-14',
        guestName: 'David Mensah',
        guestPhone: '+44 7700 900077',
        guestCountry: 'United Kingdom',
        paymentMethod: 'cash',
      }, customerCookie)
    );
    expect(resUk.status).toBe(201);
    const ukReg = (await db
      .prepare(`SELECT phone_normalized, country FROM guest_registrations WHERE id = ?`)
      .get((await resUk.json()).registrationId)) as { phone_normalized: string; country: string };
    expect(ukReg.phone_normalized).toBe('+447700900077');
    expect(ukReg.country).toBe('United Kingdom');
  });

  it('6. Supports NIN/Passport/Driver Licence selection, encrypted ID + private image storage, and hotel-configurable check-in requirements', async () => {
    // Public business API exposes safe guest policy config, never guest IDs
    const pubRes = await publicBusinessGet(
      makeJsonReq(`http://localhost/api/public/businesses/${hotelASlug}`, 'GET'),
      { params: Promise.resolve({ slug: hotelASlug }) }
    );
    expect(pubRes.status).toBe(200);
    const pubJson = await pubRes.json();
    expect(pubJson.business.guestRegistrationConfig.idRequirementMode).toBe('optional_at_booking');

    // Configure Hotel A: require Address optionally/required? Let's require ID at physical check-in + allow encrypted ID image upload
    const setCfg = await managerSettingsPatch(
      makeJsonReq('http://localhost/api/manager/settings', 'PATCH', {
        guestRegistrationConfig: {
          fields: {
            email: 'optional',
            address: 'required',
            city: 'optional',
            stateRegion: 'optional',
            country: 'optional',
            nationality: 'optional',
            dateOfBirth: 'optional',
            gender: 'optional',
          },
          idRequirementMode: 'required_at_checkin',
          collectIdDocumentImage: true,
          idRetentionDays: 30,
        },
      }, hotelACeoCookie)
    );
    expect(setCfg.status).toBe(200);

    // Booking without required Address now fails 400
    const missingAddr = await customerBookingsPost(
      makeJsonReq('http://localhost/api/customer/bookings', 'POST', {
        businessId: hotelAId,
        branchId: hotelABranchId,
        roomId: roomA103Id,
        checkInDate: '2027-01-15',
        checkOutDate: '2027-01-17',
        guestName: 'Chidi Obi',
        guestPhone: '+1 (415) 555-0199',
        paymentMethod: 'cash',
      }, customerCookie)
    );
    expect(missingAddr.status).toBe(400);
    expect((await missingAddr.json()).fieldErrors?.address).toBeDefined();

    // Booking with Address + Passport + Document Image without Privacy Consent -> fails 400
    const noConsent = await customerBookingsPost(
      makeJsonReq('http://localhost/api/customer/bookings', 'POST', {
        businessId: hotelAId,
        branchId: hotelABranchId,
        roomId: roomA103Id,
        checkInDate: '2027-01-15',
        checkOutDate: '2027-01-17',
        guestName: 'Chidi Obi',
        guestPhone: '+1 (415) 555-0199',
        guestAddress: '200 Market St',
        idType: 'international_passport',
        idNumber: 'A99887766',
        idIssuingCountry: 'Nigeria',
        idExpiryDate: '2030-05-01',
        idDocumentDataUrl: SAMPLE_ID_PNG,
        privacyConsent: false,
        paymentMethod: 'cash',
      }, customerCookie)
    );
    expect(noConsent.status).toBe(400);

    // With Privacy Consent -> succeeds & stores encrypted ID + private file outside public/
    const withId = await customerBookingsPost(
      makeJsonReq('http://localhost/api/customer/bookings', 'POST', {
        businessId: hotelAId,
        branchId: hotelABranchId,
        roomId: roomA103Id,
        checkInDate: '2027-01-15',
        checkOutDate: '2027-01-17',
        guestName: 'Chidi Obi',
        guestPhone: '+1 (415) 555-0199',
        guestAddress: '200 Market St',
        guestCity: 'San Francisco',
        idType: 'international_passport',
        idNumber: 'A99887766',
        idIssuingCountry: 'Nigeria',
        idExpiryDate: '2030-05-01',
        idDocumentDataUrl: SAMPLE_ID_PNG,
        privacyConsent: true,
        paymentMethod: 'cash',
      }, customerCookie)
    );
    expect(withId.status).toBe(201);
    const withIdJson = await withId.json();
    savedRegId = withIdJson.registrationId;
    expect(withIdJson.hasIdOnFile).toBe(true);
    expect(JSON.stringify(withIdJson)).not.toContain('A99887766');

    const db = await getDb();
    const row = (await db
      .prepare(`SELECT id_number_encrypted, id_number_masked, id_document_storage_path FROM guest_registrations WHERE id = ?`)
      .get(savedRegId)) as { id_number_encrypted: string; id_number_masked: string; id_document_storage_path: string };
    expect(row.id_number_encrypted).not.toContain('A99887766');
    expect(row.id_number_masked).toBe('*****7766');
    expect(row.id_document_storage_path).toBeTruthy();
    expect(row.id_document_storage_path).not.toContain('public');

    // Also test required_at_checkin blocking check-in when NO ID was collected at booking!
    const bookNoId = await customerBookingsPost(
      makeJsonReq('http://localhost/api/customer/bookings', 'POST', {
        businessId: hotelAId,
        branchId: hotelABranchId,
        roomId: roomA104Id,
        checkInDate: '2027-01-16',
        checkOutDate: '2027-01-18',
        guestName: 'Nadia Bello',
        guestPhone: '+2348091112233',
        guestAddress: '7 Wuse II',
        paymentMethod: 'cash',
      }, customerCookie)
    );
    expect(bookNoId.status).toBe(201);
    const bookNoIdJson = await bookNoId.json();

    const blockedCheckIn = await receptionActionPost(
      makeJsonReq(
        `http://localhost/api/staff/reception/reservations/${bookNoIdJson.reservationId}/action`,
        'POST',
        { action: 'check_in' },
        hotelARecepCookie
      ),
      { params: Promise.resolve({ id: bookNoIdJson.reservationId }) }
    );
    expect(blockedCheckIn.status).toBe(400);
    expect((await blockedCheckIn.json()).code).toBe('GUEST_ID_REQUIRED_AT_CHECKIN');

    // Physical check-in with valid 11-digit NIN succeeds
    const okCheckIn = await receptionActionPost(
      makeJsonReq(
        `http://localhost/api/staff/reception/reservations/${bookNoIdJson.reservationId}/action`,
        'POST',
        {
          action: 'check_in',
          idDetails: {
            idType: 'nin',
            idNumber: '12345678901',
            privacyConsent: true,
          },
        },
        hotelARecepCookie
      ),
      { params: Promise.resolve({ id: bookNoIdJson.reservationId }) }
    );
    expect(okCheckIn.status).toBe(200);
    expect((await okCheckIn.json()).status).toBe('checked_in');
  });

  it('7 & 8. Returning customer lookup, RBAC permission boundaries & audit logs for viewing/updating guest IDs', async () => {
    // 7. Reception searches returning guest using international or local format
    const lookupRes = await staffReceptionGet(
      makeJsonReq('http://localhost/api/staff/reception?customerSearch=08031234567', 'GET', undefined, hotelARecepCookie)
    );
    expect(lookupRes.status).toBe(200);
    const lookupJson = await lookupRes.json();
    expect(lookupJson.customers.some((c: { phone_normalized: string }) => c.phone_normalized === '+2348031234567')).toBe(true);

    // Reception does not leak raw decrypted ID numbers in bulk reservation list, only masked
    const targetRes = lookupJson.reservations.find((r: { registration_id: string }) => r.registration_id === savedRegId);
    expect(targetRes).toBeDefined();
    expect(targetRes.guest_id_masked).toBe('*****7766');
    expect(JSON.stringify(targetRes)).not.toContain('A99887766');

    // 7b. Customer profile persists additional info without duplicates
    await customerProfilePatch(
      makeJsonReq('http://localhost/api/customer/profile', 'PATCH', {
        fullName: 'Amaka Nwosu',
        phone: '+2348031234567',
        city: 'Abuja',
        country: 'Nigeria',
        nationality: 'Nigerian',
      }, customerCookie)
    );
    const profRes = await customerProfileGet(makeJsonReq('http://localhost/api/customer/profile', 'GET', undefined, customerCookie));
    const profJson = await profRes.json();
    expect(profJson.customer.city).toBe('Abuja');

    // Customer bookings never leak raw ID numbers
    const myBookings = await customerBookingsGet(makeJsonReq('http://localhost/api/customer/bookings', 'GET', undefined, customerCookie));
    const myBookingsJson = await myBookings.json();
    expect(JSON.stringify(myBookingsJson)).not.toContain('A99887766');

    // 8a. Waiter staff CANNOT access Guest ID endpoint -> 403 Forbidden
    const waiterBlocked = await guestIdGet(
      makeJsonReq(`http://localhost/api/staff/reception/guest-id/${savedRegId}`, 'GET', undefined, hotelAWaiterCookie),
      { params: Promise.resolve({ registrationId: savedRegId }) }
    );
    expect(waiterBlocked.status).toBe(403);

    // 8b. Waiter cannot view reception room/guest board either -> 403 Forbidden
    const waiterRecBlocked = await staffReceptionGet(
      makeJsonReq('http://localhost/api/staff/reception', 'GET', undefined, hotelAWaiterCookie)
    );
    expect(waiterRecBlocked.status).toBe(403);

    // 8c. Authorized Receptionist CAN reveal decrypted ID & view document image + creates audit log
    const recepReveal = await guestIdGet(
      makeJsonReq(`http://localhost/api/staff/reception/guest-id/${savedRegId}`, 'GET', undefined, hotelARecepCookie),
      { params: Promise.resolve({ registrationId: savedRegId }) }
    );
    expect(recepReveal.status).toBe(200);
    const revealJson = await recepReveal.json();
    expect(revealJson.registration.idNumber).toBe('A99887766');

    const recepDoc = await guestIdGet(
      makeJsonReq(`http://localhost/api/staff/reception/guest-id/${savedRegId}?download=1`, 'GET', undefined, hotelARecepCookie),
      { params: Promise.resolve({ registrationId: savedRegId }) }
    );
    expect(recepDoc.status).toBe(200);
    expect(recepDoc.headers.get('content-type')).toBe('image/png');

    // Receptionist updates guest profile & ID
    const patchRes = await guestIdPatch(
      makeJsonReq(`http://localhost/api/staff/reception/guest-id/${savedRegId}`, 'PATCH', {
        city: 'Lagos',
        idType: 'drivers_licence',
        idNumber: 'DL-NG-554433',
      }, hotelARecepCookie),
      { params: Promise.resolve({ registrationId: savedRegId }) }
    );
    expect(patchRes.status).toBe(200);
    expect((await patchRes.json()).registration.idNumberMasked).toBe('********4433');

    const db = await getDb();
    const auditActions = (await db
      .prepare(`SELECT action FROM audit_logs WHERE business_id = ? AND entity_id = ?`)
      .all(hotelAId, savedRegId)) as Array<{ action: string }>;
    const actionNames = auditActions.map((a) => a.action);
    expect(actionNames).toContain('guest_id_number_viewed');
    expect(actionNames).toContain('guest_id_document_viewed');
    expect(actionNames).toContain('guest_id_updated');
  });

  it('9. Enforces strict multi-tenant isolation & supports ID retention deletion policy', async () => {
    // Hotel B receptionist CANNOT search or access Hotel A's guest or ID
    const crossSearch = await staffCustomersGet(
      makeJsonReq('http://localhost/api/staff/customers?phone=%2B2348031234567', 'GET', undefined, hotelBRecepCookie)
    );
    expect(crossSearch.status).toBe(200);
    const crossSearchJson = await crossSearch.json();
    expect(crossSearchJson.matches.length).toBe(0);
    expect(crossSearchJson.exactMatch).toBeNull();

    const crossIdAccess = await guestIdGet(
      makeJsonReq(`http://localhost/api/staff/reception/guest-id/${savedRegId}`, 'GET', undefined, hotelBRecepCookie),
      { params: Promise.resolve({ registrationId: savedRegId }) }
    );
    expect(crossIdAccess.status).toBe(403);

    // Test retention purge removes expired ID file and clears encrypted ID while logging compliance event
    const db = await getDb();
    await db
      .prepare(`UPDATE guest_registrations SET id_document_retention_until = '2020-01-01T00:00:00Z' WHERE id = ?`)
      .run(savedRegId);
    const purgeRes = await purgeExpiredGuestIdDocuments(db, hotelAId);
    expect(purgeRes.purgedCount).toBe(1);

    const purgedRow = (await db
      .prepare(`SELECT id_number_encrypted, id_document_storage_path, id_document_deleted_at FROM guest_registrations WHERE id = ?`)
      .get(savedRegId)) as { id_number_encrypted: string; id_document_storage_path: string; id_document_deleted_at: string | null };
    expect(purgedRow.id_number_encrypted).toBe('');
    expect(purgedRow.id_document_storage_path).toBe('');
    expect(purgedRow.id_document_deleted_at).toBeTruthy();

    // Early manual delete endpoint works cleanly too on another reservation
    const resDelTest = await customerBookingsPost(
      makeJsonReq('http://localhost/api/customer/bookings', 'POST', {
        businessId: hotelAId,
        branchId: hotelABranchId,
        roomId: roomA105Id,
        checkInDate: '2027-02-01',
        checkOutDate: '2027-02-02',
        guestName: 'Delete Test Guest',
        guestPhone: '+2348089998877',
        guestAddress: '1 Marina',
        idType: 'other_government_id',
        idNumber: 'VOTER-11223344',
        privacyConsent: true,
        paymentMethod: 'cash',
      }, customerCookie)
    );
    const delRegId = (await resDelTest.json()).registrationId;
    const delRes = await guestIdDelete(
      makeJsonReq(`http://localhost/api/staff/reception/guest-id/${delRegId}`, 'DELETE', undefined, hotelARecepCookie),
      { params: Promise.resolve({ registrationId: delRegId }) }
    );
    expect(delRes.status).toBe(200);
  });

  it('10. Restaurant food/drink ordering works normally without asking for hotel ID details', async () => {
    const restOrder = await customerOrdersPost(
      makeJsonReq('http://localhost/api/customer/orders', 'POST', {
        businessId: restId,
        branchId: restBranchId,
        orderType: 'takeaway',
        paymentChoice: 'pay_at_business',
        items: [{ productId: restProductId, quantity: 2 }],
      }, customerCookie)
    );
    expect(restOrder.status).toBe(201);
    const restJson = await restOrder.json();
    expect(restJson.orderRef).toBeTruthy();
  });
});
