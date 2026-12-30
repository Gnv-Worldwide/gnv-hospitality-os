import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join(os.tmpdir(), `gnv-upload-hardening-${Date.now()}.db`);
process.env.HOSPITALITY_DB_PATH = TEST_DB_PATH;
process.env.CRON_SECRET = 'upload_hardening_cron_secret_1234567890';

import { closeDbForTest, getDb, newId } from '@/lib/db/client';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { ensureGnvPlatformBaseline } from '@/lib/db/seed';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import {
  MAX_FILE_UPLOAD_BYTES,
  MAX_GUEST_ID_BASE64_CHARS,
  MAX_GUEST_ID_JSON_REQUEST_BYTES,
  MAX_GUEST_ID_UPLOAD_BYTES,
  MAX_MULTIPART_FILES_TOTAL_BYTES,
  MAX_MULTIPART_REQUEST_BYTES,
  validateClientUploadFiles,
} from '@/lib/utils/format';
import {
  getPrivateFilesRoot,
  getPublicUploadDir,
  inspectMaintenanceAttachmentMagicBytes,
  storeValidatedMaintenanceAttachment,
  storeValidatedSupportAttachment,
  storeValidatedUpload,
  storeValidatedVerificationDocument,
} from '@/lib/storage/media';
import {
  getBusinessGuestRegistrationConfig,
  saveGuestIdDocumentToPrivateStorage,
  validateGuestRegistrationInput,
} from '@/lib/domain/guest-registration';
import { attachMaintenanceFileMetadata } from '@/lib/domain/maintenance';
import { loginPlatformAdminWithMfaInTest } from './helpers/platform-mfa';
import { POST as registerBusinessRoute } from '@/app/api/businesses/register/route';
import { POST as authRegisterRoute } from '@/app/api/auth/register/route';
import { POST as loginRoute } from '@/app/api/auth/login/route';
import { PATCH as superAdminBizPatch } from '@/app/api/super-admin/businesses/[id]/route';
import { POST as uploadPost } from '@/app/api/upload/route';
import { GET as uploadGet } from '@/app/api/uploads/[filename]/route';
import { POST as supportPost } from '@/app/api/support/route';
import { POST as supportAttachPost } from '@/app/api/support/attachments/route';
import { GET as supportAttachGet } from '@/app/api/support/attachments/[id]/route';
import { POST as verificationPost } from '@/app/api/super-admin/verification/route';
import { POST as maintenancePost, PATCH as maintenancePatch } from '@/app/api/manager/maintenance/route';
import { GET as maintenanceAttachGet } from '@/app/api/maintenance/attachments/[attachmentId]/route';
import { POST as customerBookingsPost } from '@/app/api/customer/bookings/route';
import { GET as staffGuestIdGet, PATCH as staffGuestIdPatch } from '@/app/api/staff/reception/guest-id/[registrationId]/route';

function makeJsonReq(url: string, method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE_NAME}=${cookie}`;
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

const PNG_HEADER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const WEBP_HEADER = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  0x56, 0x50, 0x38, 0x20, 0x18, 0x00, 0x00, 0x00,
]);
const PDF_HEADER = Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n', 'ascii');
const MP4_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]);
const MOV_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, 0x00, 0x00, 0x00, 0x00]);
const WEBM_BYTES = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01, 0x00, 0x00, 0x00]);

function paddedPayload(header: Buffer, targetBytes: number): Buffer {
  if (header.byteLength >= targetBytes) return header.subarray(0, targetBytes);
  return Buffer.concat([header, Buffer.alloc(targetBytes - header.byteLength, 0)]);
}

describe('HOSPITALITY OS — Pre-Cutover Upload Hardening & Security Boundaries', () => {
  let superAdminCookie = '';
  let bizAId = '';
  let bizABranchId = '';
  let bizACeoCookie = '';
  let bizAMgrCookie = '';
  let bizACeoUserId = '';
  let bizBId = '';
  let bizBCeoCookie = '';
  let bizBCeoUserId = '';
  let bizATicketId = '';
  let bizATicketAttachId = '';
  let bizAMaintReqId = '';
  let bizAMaintAttachId = '';
  let bizARoomId = '';
  let customerCookie = '';

  const uploadedPublicFilenames: string[] = [];

  beforeAll(async () => {
    const db = await getDb();
    await ensureGnvPlatformBaseline(db);

    const saLogin = await loginPlatformAdminWithMfaInTest('superadmin@gnvworldwide.com', 'GnvSuperAdmin2027!');
    expect(saLogin.status).toBe(200);
    superAdminCookie = saLogin.cookie;

    // Business A
    const regA = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Savannah Palms Hotel',
        category: 'Hotels',
        businessEmail: 'info@savannahpalms.test',
        phone: '+2348051001100',
        address: '10 Bourdillon Road',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Adaora Nwosu',
        ownerEmail: 'ceo-a@savannahpalms.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const jA = await regA.json();
    bizAId = jA.business.id;
    bizABranchId = jA.business.primaryBranchId;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo-a@savannahpalms.test'`).run();
    const uA = (await db.prepare(`SELECT id FROM users WHERE LOWER(email) = 'ceo-a@savannahpalms.test'`).get()) as { id: string };
    bizACeoUserId = uA.id;
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${bizAId}`,
        'PATCH',
        { action: 'activate', extendDays: 365, reason: 'Upload hardening tests' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: bizAId }) }
    );
    bizACeoCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo-a@savannahpalms.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(bizACeoCookie).toBeTruthy();

    const mgrAId = newId('usr');
    await db
      .prepare(
        `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type, email_verified, must_change_password)
         VALUES (?, 'gm-a@savannahpalms.test', '+2348051001199', ?, 'Operational GM', 'staff', 1, 0)`
      )
      .run(mgrAId, hashPassword('ManagerPass123!'));
    await db
      .prepare(
        `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
         VALUES (?, ?, ?, ?, NULL, 'manager', 'SP-GM1', ?)`
      )
      .run(newId('emp'), mgrAId, bizAId, bizABranchId, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.manager));
    bizAMgrCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'gm-a@savannahpalms.test',
            password: 'ManagerPass123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(bizAMgrCookie).toBeTruthy();

    // Business B
    const regB = await registerBusinessRoute(
      makeJsonReq('http://localhost/api/businesses/register', 'POST', {
        businessName: 'Creekside Lounge',
        category: 'Restaurants & Bars',
        businessEmail: 'info@creeksidelounge.test',
        phone: '+2348052002200',
        address: '5 Admiralty Way',
        city: 'Lagos',
        state: 'Lagos',
        country: 'Nigeria',
        ownerName: 'Emeka Okafor',
        ownerEmail: 'ceo-b@creeksidelounge.test',
        ownerPassword: 'Password123!',
        ownerDateOfBirth: '1988-05-14',
      })
    );
    const jB = await regB.json();
    bizBId = jB.business.id;
    await db.prepare(`UPDATE users SET email_verified = 1 WHERE LOWER(email) = 'ceo-b@creeksidelounge.test'`).run();
    const uB = (await db.prepare(`SELECT id FROM users WHERE LOWER(email) = 'ceo-b@creeksidelounge.test'`).get()) as { id: string };
    bizBCeoUserId = uB.id;
    await superAdminBizPatch(
      makeJsonReq(
        `http://localhost/api/super-admin/businesses/${bizBId}`,
        'PATCH',
        { action: 'activate', extendDays: 365, reason: 'Upload hardening tests B' },
        superAdminCookie
      ),
      { params: Promise.resolve({ id: bizBId }) }
    );
    bizBCeoCookie =
      (
        await loginRoute(
          makeJsonReq('http://localhost/api/auth/login', 'POST', {
            email: 'ceo-b@creeksidelounge.test',
            password: 'Password123!',
          })
        )
      ).cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(bizBCeoCookie).toBeTruthy();

    // Seed Room + Customer for Guest ID Base64 JSON boundary tests on Business A
    const catId = newId('cat');
    bizARoomId = newId('rm');
    await db
      .prepare(`INSERT INTO room_categories (id, business_id, branch_id, name, base_price, max_occupancy) VALUES (?, ?, ?, 'Deluxe Suite', 45000, 2)`)
      .run(catId, bizAId, bizABranchId);
    await db
      .prepare(
        `INSERT INTO rooms (id, business_id, branch_id, category_id, room_number, price_per_night, status, is_active)
         VALUES (?, ?, ?, ?, '101', 45000, 'available', 1)`
      )
      .run(bizARoomId, bizAId, bizABranchId, catId);

    const custReg = await authRegisterRoute(
      makeJsonReq('http://localhost/api/auth/register', 'POST', {
        fullName: 'Amaka Guest',
        email: 'amaka.guest@test.local',
        phone: '+2348063003300',
        password: 'GuestPass123!',
        role: 'customer',
      })
    );
    expect(custReg.status).toBe(201);
    customerCookie = custReg.cookies.get(SESSION_COOKIE_NAME)?.value || '';
    expect(customerCookie).toBeTruthy();
  });

  afterAll(async () => {
    await closeDbForTest();
    try {
      if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
    } catch {
      // ignore
    }
    const pubDir = getPublicUploadDir();
    for (const f of uploadedPublicFilenames) {
      const p = path.join(pubDir, f);
      if (fs.existsSync(p)) fs.rmSync(p, { force: true });
    }
    for (const id of [bizAId, bizBId]) {
      if (!id) continue;
      const privDir = path.join(getPrivateFilesRoot(), id);
      if (fs.existsSync(privDir)) fs.rmSync(privDir, { recursive: true, force: true });
      const guestDir = path.resolve(process.cwd(), '.private_storage', 'guest_ids', id);
      if (fs.existsSync(guestDir)) fs.rmSync(guestDir, { recursive: true, force: true });
    }
  });

  it('Enforces exact 4 MB single-file limit and rejects 4 MB + 1 B across /api/upload (public assets & private transfer proofs)', async () => {
    const exact4MbPng = paddedPayload(PNG_HEADER, MAX_FILE_UPLOAD_BYTES);
    const fdExact = new FormData();
    fdExact.append('file', new Blob([new Uint8Array(exact4MbPng)], { type: 'image/png' }), 'logo-4mb.png');
    const resExact = await uploadPost(
      new NextRequest('http://localhost/api/upload', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
        body: fdExact,
      })
    );
    expect(resExact.status).toBe(201);
    const jExact = await resExact.json();
    uploadedPublicFilenames.push(jExact.filename);
    expect(jExact.visibility).toBe('public');

    // Private transfer proof up to 4 MB accepted
    const fdPriv = new FormData();
    fdPriv.append('purpose', 'transfer_proof');
    fdPriv.append('file', new Blob([new Uint8Array(WEBP_HEADER)], { type: 'image/webp' }), 'proof.webp');
    const resPriv = await uploadPost(
      new NextRequest('http://localhost/api/upload', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
        body: fdPriv,
      })
    );
    expect(resPriv.status).toBe(201);
    const jPriv = await resPriv.json();
    expect(jPriv.visibility).toBe('private');

    // Signed private URL works for owner Business A CEO and rejects Business B CEO
    const okGet = await uploadGet(
      new NextRequest(`http://localhost${jPriv.signedUrl}`, {
        method: 'GET',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
      }),
      { params: Promise.resolve({ filename: jPriv.filename }) }
    );
    expect(okGet.status).toBe(200);

    const crossGet = await uploadGet(
      new NextRequest(`http://localhost${jPriv.signedUrl}`, {
        method: 'GET',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizBCeoCookie}` },
      }),
      { params: Promise.resolve({ filename: jPriv.filename }) }
    );
    expect(crossGet.status).toBe(403);

    // 4 MB + 1 B rejected with 400
    const over4Mb = paddedPayload(PNG_HEADER, MAX_FILE_UPLOAD_BYTES + 1);
    const fdOver = new FormData();
    fdOver.append('file', new Blob([new Uint8Array(over4Mb)], { type: 'image/png' }), 'over4mb.png');
    const resOver = await uploadPost(
      new NextRequest('http://localhost/api/upload', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
        body: fdOver,
      })
    );
    expect(resOver.status).toBe(400);
    expect((await resOver.json()).code).toBe('FILE_TOO_LARGE');

    // Content-Length above serverless ceiling rejected cleanly with HTTP 413
    const clReq = new NextRequest('http://localhost/api/upload', {
      method: 'POST',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}`,
        'content-length': String(MAX_MULTIPART_REQUEST_BYTES + 1),
      },
      body: fdPriv,
    });
    const res413 = await uploadPost(clReq);
    expect(res413.status).toBe(413);
    expect((await res413.json()).code).toBe('PAYLOAD_TOO_LARGE');

    // Missing Content-Length header + bloated FormData fields exceeding request ceiling still rejected cleanly (413)
    const fdBloated = new FormData();
    fdBloated.append('purpose', 'brand_asset');
    fdBloated.append('notes', 'x'.repeat(MAX_MULTIPART_REQUEST_BYTES + 100));
    fdBloated.append('file', new Blob([new Uint8Array(PNG_HEADER)], { type: 'image/png' }), 'ok.png');
    const missingClBloatedRes = await uploadPost(
      new NextRequest('http://localhost/api/upload', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
        body: fdBloated,
      })
    );
    expect(missingClBloatedRes.status).toBe(413);
    expect((await missingClBloatedRes.json()).code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('Enforces 4 MB & 413 multi-file limits across /api/support and /api/support/attachments plus tenant RBAC', async () => {
    // 1. Valid 4 MB PDF support evidence accepted cleanly
    const pdf4Mb = paddedPayload(PDF_HEADER, MAX_FILE_UPLOAD_BYTES);
    const supFd = new FormData();
    supFd.append('subject', 'POS printer offline after update');
    supFd.append('category', 'technical');
    supFd.append('priority', 'high');
    supFd.append('severity', 'high');
    supFd.append('message', 'Attached exact 4 MB diagnostic PDF report.');
    supFd.append('file', new Blob([new Uint8Array(pdf4Mb)], { type: 'application/pdf' }), 'diagnostic-4mb.pdf');

    const supRes = await supportPost(
      new NextRequest('http://localhost/api/support', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
        body: supFd,
      })
    );
    expect(supRes.status).toBe(201);
    const supJson = await supRes.json();
    bizATicketId = supJson.ticketId;
    bizATicketAttachId = supJson.attachments[0].id;
    expect(supJson.attachments[0].fileSizeBytes).toBe(MAX_FILE_UPLOAD_BYTES);

    // Tenant A CEO can download; Tenant B CEO gets 403
    const ownGet = await supportAttachGet(
      new NextRequest(`http://localhost/api/support/attachments/${bizATicketAttachId}`, {
        method: 'GET',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
      }),
      { params: Promise.resolve({ id: bizATicketAttachId }) }
    );
    expect(ownGet.status).toBe(200);

    const crossSupGet = await supportAttachGet(
      new NextRequest(`http://localhost/api/support/attachments/${bizATicketAttachId}`, {
        method: 'GET',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizBCeoCookie}` },
      }),
      { params: Promise.resolve({ id: bizATicketAttachId }) }
    );
    expect(crossSupGet.status).toBe(403);

    // Tenant B CEO cannot upload attachment onto Tenant A's ticket
    const crossAttachFd = new FormData();
    crossAttachFd.append('ticketId', bizATicketId);
    crossAttachFd.append('file', new Blob([new Uint8Array(PNG_HEADER)], { type: 'image/png' }), 'intrusion.png');
    const crossAttachRes = await supportAttachPost(
      new NextRequest('http://localhost/api/support/attachments', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizBCeoCookie}` },
        body: crossAttachFd,
      })
    );
    expect([403, 404]).toContain(crossAttachRes.status);

    // 2. Single 4 MB + 1 B attachment rejected with 400
    const overFd = new FormData();
    overFd.append('ticketId', bizATicketId);
    overFd.append('file', new Blob([new Uint8Array(paddedPayload(PDF_HEADER, MAX_FILE_UPLOAD_BYTES + 1))], { type: 'application/pdf' }), 'too-big.pdf');
    const overRes = await supportAttachPost(
      new NextRequest('http://localhost/api/support/attachments', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
        body: overFd,
      })
    );
    expect(overRes.status).toBe(400);
    expect((await overRes.json()).code).toBe('FILE_TOO_LARGE');

    // 3. Two valid 2.5 MB files combined (5 MB > aggregate multipart cap) rejected with 413
    const halfBig = paddedPayload(PNG_HEADER, 2_500_000);
    const multiFd = new FormData();
    multiFd.append('subject', 'Multi-file cap test');
    multiFd.append('category', 'technical');
    multiFd.append('message', 'Combined payload exceeds Vercel ceiling.');
    multiFd.append('file', new Blob([new Uint8Array(halfBig)], { type: 'image/png' }), 'shot1.png');
    multiFd.append('file', new Blob([new Uint8Array(halfBig)], { type: 'image/png' }), 'shot2.png');
    const multiRes = await supportPost(
      new NextRequest('http://localhost/api/support', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
        body: multiFd,
      })
    );
    expect(multiRes.status).toBe(413);
    expect((await multiRes.json()).code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('Enforces 4 MB KYC document limit on /api/super-admin/verification and rejects > 4 MB and SVGs', async () => {
    const kycWebp4Mb = paddedPayload(WEBP_HEADER, MAX_FILE_UPLOAD_BYTES);
    const okFd = new FormData();
    okFd.append('businessId', bizAId);
    okFd.append('documentType', 'cac_certificate');
    okFd.append('documentTitle', 'CAC Certificate');
    okFd.append('file', new Blob([new Uint8Array(kycWebp4Mb)], { type: 'image/webp' }), 'cac.webp');

    const okRes = await verificationPost(
      new NextRequest('http://localhost/api/super-admin/verification', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
        body: okFd,
      })
    );
    expect(okRes.status).toBe(201);

    // 4 MB + 1 B KYC PDF rejected
    const overFd = new FormData();
    overFd.append('businessId', bizAId);
    overFd.append('documentType', 'tax_clearance');
    overFd.append('file', new Blob([new Uint8Array(paddedPayload(PDF_HEADER, MAX_FILE_UPLOAD_BYTES + 1))], { type: 'application/pdf' }), 'tax.pdf');
    const overRes = await verificationPost(
      new NextRequest('http://localhost/api/super-admin/verification', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
        body: overFd,
      })
    );
    expect(overRes.status).toBe(400);
    expect((await overRes.json()).code).toBe('FILE_TOO_LARGE');

    // SVG disguised as PNG rejected
    const svgFd = new FormData();
    svgFd.append('businessId', bizAId);
    svgFd.append('documentType', 'other');
    svgFd.append('file', new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], { type: 'image/png' }), 'evil.png');
    const svgRes = await verificationPost(
      new NextRequest('http://localhost/api/super-admin/verification', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
        body: svgFd,
      })
    );
    expect(svgRes.status).toBe(400);
    expect((await svgRes.json()).code).toBe('INVALID_FILE_CONTENT');
  });

  it('Disables maintenance video uploads across UI validation, API routes, domain helpers, and magic bytes, and enforces 4 MB + 413 limits', async () => {
    // Magic-byte inspection no longer accepts video signatures
    expect(inspectMaintenanceAttachmentMagicBytes(MP4_BYTES)).toBeNull();
    expect(inspectMaintenanceAttachmentMagicBytes(MOV_BYTES)).toBeNull();
    expect(inspectMaintenanceAttachmentMagicBytes(WEBM_BYTES)).toBeNull();

    // Direct storage helper rejects videos
    await expect(
      storeValidatedMaintenanceAttachment({
        bytes: MP4_BYTES,
        declaredMime: 'video/mp4',
        businessId: bizAId,
        userId: bizACeoUserId,
      })
    ).rejects.toThrow(/Video uploads are disabled/i);

    await expect(
      storeValidatedMaintenanceAttachment({
        bytes: WEBM_BYTES,
        declaredMime: 'application/octet-stream',
        businessId: bizAId,
        userId: bizACeoUserId,
      })
    ).rejects.toThrow(/Unsupported or unsafe file format/i);

    // Valid maintenance creation with 4 MB PNG photo succeeds
    const createFd = new FormData();
    createFd.append('action', 'create');
    createFd.append('branchId', bizABranchId);
    createFd.append('assetType', 'equipment');
    createFd.append('equipmentName', 'Main Chiller');
    createFd.append('title', 'Chiller condenser fan fault');
    createFd.append('description', 'Compressor vibration exceeds threshold.');
    createFd.append('urgency', 'high');
    createFd.append('estimatedCost', '85000');
    createFd.append('attachmentType', 'photo');
    createFd.append('files', new Blob([new Uint8Array(paddedPayload(PNG_HEADER, MAX_FILE_UPLOAD_BYTES))], { type: 'image/png' }), 'chiller-4mb.png');

    const createRes = await maintenancePost(
      new NextRequest('http://localhost/api/manager/maintenance', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizAMgrCookie}` },
        body: createFd,
      })
    );
    expect(createRes.status).toBe(201);
    const createdJson = await createRes.json();
    bizAMaintReqId = createdJson.id;

    const db = await getDb();
    const attRow = (await db
      .prepare(`SELECT id FROM maintenance_attachments WHERE maintenance_request_id = ? LIMIT 1`)
      .get(bizAMaintReqId)) as { id: string };
    bizAMaintAttachId = attRow.id;

    // Cross-tenant maintenance attachment read denied
    const crossMaintGet = await maintenanceAttachGet(
      new NextRequest(`http://localhost/api/maintenance/attachments/${bizAMaintAttachId}`, {
        method: 'GET',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizBCeoCookie}` },
      }),
      { params: Promise.resolve({ attachmentId: bizAMaintAttachId }) }
    );
    expect(crossMaintGet.status).toBe(403);

    // Direct domain guard rejects video attachmentType
    await expect(
      attachMaintenanceFileMetadata(db, {
        businessId: bizAId,
        requestId: bizAMaintReqId,
        attachmentType: 'video' as unknown as 'photo',
        fileName: 'clip.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: 1024,
        storageProvider: 'local_encrypted',
        storagePath: 'x',
        urlOrKey: 'x',
        uploadedByUserId: bizACeoUserId,
        uploadedByName: 'CEO',
        uploadedByRole: 'ceo',
      })
    ).rejects.toThrow(/Video uploads are disabled/i);

    // POST /api/manager/maintenance rejects attachmentType=video & video MIME
    const vidFd = new FormData();
    vidFd.append('action', 'upload_attachment');
    vidFd.append('requestId', bizAMaintReqId);
    vidFd.append('attachmentType', 'video');
    vidFd.append('file', new Blob([new Uint8Array(MP4_BYTES)], { type: 'video/mp4' }), 'clip.mp4');
    const vidRes = await maintenancePost(
      new NextRequest('http://localhost/api/manager/maintenance', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizAMgrCookie}` },
        body: vidFd,
      })
    );
    expect(vidRes.status).toBe(400);
    expect((await vidRes.json()).code).toBe('VIDEO_UPLOADS_DISABLED');

    // PATCH /api/manager/maintenance rejects > 4 MB file & multi-file > aggregate cap
    const overPatchFd = new FormData();
    overPatchFd.append('id', bizAMaintReqId);
    overPatchFd.append('action', 'update_progress');
    overPatchFd.append('file', new Blob([new Uint8Array(paddedPayload(JPEG_HEADER, MAX_FILE_UPLOAD_BYTES + 1))], { type: 'image/jpeg' }), 'huge.jpg');
    const overPatchRes = await maintenancePatch(
      new NextRequest('http://localhost/api/manager/maintenance', {
        method: 'PATCH',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizAMgrCookie}` },
        body: overPatchFd,
      })
    );
    expect(overPatchRes.status).toBe(400);
    expect((await overPatchRes.json()).code).toBe('FILE_TOO_LARGE');

    const aggFd = new FormData();
    aggFd.append('action', 'upload_attachment');
    aggFd.append('requestId', bizAMaintReqId);
    aggFd.append('attachmentType', 'photo');
    aggFd.append('files', new Blob([new Uint8Array(paddedPayload(PNG_HEADER, 2_300_000))], { type: 'image/png' }), 'a.png');
    aggFd.append('files', new Blob([new Uint8Array(paddedPayload(PNG_HEADER, 2_300_000))], { type: 'image/png' }), 'b.png');
    const aggRes = await maintenancePost(
      new NextRequest('http://localhost/api/manager/maintenance', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizAMgrCookie}` },
        body: aggFd,
      })
    );
    expect(aggRes.status).toBe(413);
    expect((await aggRes.json()).code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('Enforces Guest ID 3 MB Base64 limit pre-decode, supports 3 MB JSON bookings, rejects > 3 MB / 413 JSON & preserves tenant isolation', async () => {
    const exact3MbWebp = paddedPayload(WEBP_HEADER, MAX_GUEST_ID_UPLOAD_BYTES);
    const webpDataUrl3Mb = `data:image/webp;base64,${exact3MbWebp.toString('base64')}`;
    expect(webpDataUrl3Mb.split(',')[1].length).toBe(MAX_GUEST_ID_BASE64_CHARS);

    const db = await getDb();
    const regConfig = await getBusinessGuestRegistrationConfig(db, bizAId);
    const validInput = validateGuestRegistrationInput(
      regConfig,
      {
        fullName: 'Amaka Guest',
        phone: '+2348063003300',
        address: '15 Ozumba Mbadiwe',
        city: 'Lagos',
        country: 'Nigeria',
        idType: 'international_passport',
        idNumber: 'A12345678',
        idIssuingCountry: 'Nigeria',
        idExpiryDate: '2030-12-01',
        idDocumentDataUrl: webpDataUrl3Mb,
        privacyConsent: true,
      },
      'booking',
      { checkInDate: '2027-02-01' }
    );
    expect(validInput).toEqual(expect.objectContaining({ valid: true }));

    // Full end-to-end POST /api/customer/bookings with a 3 MB Base64 ID passes JSON ceiling (~4.19 MB < 4.45 MB)
    const bookingRes = await customerBookingsPost(
      makeJsonReq(
        'http://localhost/api/customer/bookings',
        'POST',
        {
          businessId: bizAId,
          branchId: bizABranchId,
          roomId: bizARoomId,
          checkInDate: '2027-02-01',
          checkOutDate: '2027-02-03',
          guestName: 'Amaka Guest',
          guestPhone: '+2348063003300',
          guestAddress: '15 Ozumba Mbadiwe',
          guestCity: 'Lagos',
          guestCountry: 'Nigeria',
          idType: 'international_passport',
          idNumber: 'A12345678',
          idIssuingCountry: 'Nigeria',
          idExpiryDate: '2030-12-01',
          idDocumentDataUrl: webpDataUrl3Mb,
          privacyConsent: true,
          paymentMethod: 'cash',
        },
        customerCookie
      )
    );
    expect(bookingRes.status).toBe(201);
    const bookingJson = await bookingRes.json();
    expect(bookingJson.reservationId).toBeTruthy();

    // Private Guest ID access: Biz A CEO authorized; Biz B CEO blocked (403)
    const regRow = (await db
      .prepare(`SELECT id FROM guest_registrations WHERE reservation_id = ? LIMIT 1`)
      .get(bookingJson.reservationId)) as { id: string };
    expect(regRow?.id).toBeTruthy();

    const ceoAGetId = await staffGuestIdGet(
      new NextRequest(`http://localhost/api/staff/reception/guest-id/${regRow.id}`, {
        method: 'GET',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizACeoCookie}` },
      }),
      { params: Promise.resolve({ registrationId: regRow.id }) }
    );
    expect(ceoAGetId.status).toBe(200);
    const ceoAGetJson = await ceoAGetId.json();
    expect(ceoAGetJson.registration.signedDocumentUrl).toBeTruthy();

    const ceoBGetId = await staffGuestIdGet(
      new NextRequest(`http://localhost/api/staff/reception/guest-id/${regRow.id}`, {
        method: 'GET',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${bizBCeoCookie}` },
      }),
      { params: Promise.resolve({ registrationId: regRow.id }) }
    );
    expect(ceoBGetId.status).toBe(403);

    // PATCH /api/staff/reception/guest-id/[id] accepts 3 MB PDF update
    const exact3MbPdfDataUrl = `data:application/pdf;base64,${paddedPayload(PDF_HEADER, MAX_GUEST_ID_UPLOAD_BYTES).toString('base64')}`;
    const patch3MbRes = await staffGuestIdPatch(
      makeJsonReq(
        `http://localhost/api/staff/reception/guest-id/${regRow.id}`,
        'PATCH',
        { idDocumentDataUrl: exact3MbPdfDataUrl },
        bizACeoCookie
      ),
      { params: Promise.resolve({ registrationId: regRow.id }) }
    );
    expect(patch3MbRes.status).toBe(200);

    // Over 3 MB (3 MB + 1 B) rejected BEFORE Base64 Buffer.from(..., 'base64') decode
    const over3MbPdf = paddedPayload(PDF_HEADER, MAX_GUEST_ID_UPLOAD_BYTES + 1);
    const over3MbDataUrl = `data:application/pdf;base64,${over3MbPdf.toString('base64')}`;
    const bufFromSpy = vi.spyOn(Buffer, 'from');
    try {
      await expect(saveGuestIdDocumentToPrivateStorage(bizAId, over3MbDataUrl)).rejects.toThrow(/must not exceed 3 MB/i);
      const base64DecodeCalls = bufFromSpy.mock.calls.filter((c) => (c as unknown[])[1] === 'base64');
      expect(base64DecodeCalls).toHaveLength(0);
    } finally {
      bufFromSpy.mockRestore();
    }

    // API routes reject > 3 MB guest ID & oversized JSON even without Content-Length header
    const overPatchRes = await staffGuestIdPatch(
      makeJsonReq(
        `http://localhost/api/staff/reception/guest-id/${regRow.id}`,
        'PATCH',
        { idDocumentDataUrl: over3MbDataUrl },
        bizACeoCookie
      ),
      { params: Promise.resolve({ registrationId: regRow.id }) }
    );
    expect(overPatchRes.status).toBe(400);

    const overJsonRes = await customerBookingsPost(
      makeJsonReq(
        'http://localhost/api/customer/bookings',
        'POST',
        {
          businessId: bizAId,
          branchId: bizABranchId,
          roomId: bizARoomId,
          checkInDate: '2027-03-01',
          checkOutDate: '2027-03-02',
          guestName: 'Amaka Guest',
          guestPhone: '+2348063003300',
          guestAddress: 'x'.repeat(MAX_GUEST_ID_JSON_REQUEST_BYTES + 500),
          privacyConsent: true,
          paymentMethod: 'cash',
        },
        customerCookie
      )
    );
    expect(overJsonRes.status).toBe(413);
    expect((await overJsonRes.json()).code).toBe('PAYLOAD_TOO_LARGE');

    // Spoofed SVG disguised inside image/png DataURL rejected
    const fakePngSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8').toString('base64');
    await expect(saveGuestIdDocumentToPrivateStorage(bizAId, `data:image/png;base64,${fakePngSvg}`)).rejects.toThrow(
      /Invalid or unsafe ID document content/i
    );

    // Helper coverage for storage functions & client validator
    await expect(
      storeValidatedUpload({ bytes: paddedPayload(PNG_HEADER, MAX_FILE_UPLOAD_BYTES + 1), visibility: 'public' })
    ).rejects.toThrow(/4 MB/i);
    await expect(
      storeValidatedSupportAttachment({
        bytes: Buffer.from('<html><script>xss()</script></html>'),
        declaredMime: 'application/pdf',
        scopeId: bizAId,
        userId: bizACeoUserId,
      })
    ).rejects.toThrow(/Unsupported or unsafe file format/i);
    await expect(
      storeValidatedVerificationDocument({
        bytes: Buffer.from('<svg/>'),
        declaredMime: 'image/svg+xml',
        businessId: bizAId,
        userId: bizBCeoUserId,
      })
    ).rejects.toThrow(/SVG/i);

    const makeMockFile = (name: string, size: number, type: string) => ({ name, size, type } as unknown as File);
    expect(validateClientUploadFiles([makeMockFile('vid.mp4', 1024, 'video/mp4')])).toMatch(/Video uploads are disabled/i);
    expect(validateClientUploadFiles([makeMockFile('big.pdf', MAX_FILE_UPLOAD_BYTES + 1, 'application/pdf')])).toMatch(/4 MB/i);
    expect(
      validateClientUploadFiles([
        makeMockFile('a.png', Math.ceil(MAX_MULTIPART_FILES_TOTAL_BYTES / 2) + 10_000, 'image/png'),
        makeMockFile('b.png', Math.ceil(MAX_MULTIPART_FILES_TOTAL_BYTES / 2) + 10_000, 'image/png'),
      ])
    ).toMatch(/Combined uploaded files exceed the 4 MB/i);
    expect(validateClientUploadFiles([makeMockFile('ok.webp', MAX_FILE_UPLOAD_BYTES, 'image/webp')])).toBeNull();
  });
});
