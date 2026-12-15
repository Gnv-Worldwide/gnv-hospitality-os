import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, withTransaction } from '@/lib/db/client';
import { hashPassword } from '@/lib/auth/crypto';
import { ROLE_DEFAULT_PERMISSIONS } from '@/lib/auth/permissions';
import { createUserSession, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { setupSubscriptionOnBusinessRegistration } from '@/lib/saas/subscriptions';
import { handleApiError, slugify } from '@/lib/utils/format';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const businessName = String(body.businessName || '').trim();
    const category = String(body.category || 'Hotels').trim();
    const description = String(body.description || '').trim();
    const address = String(body.address || '').trim();
    const city = String(body.city || '').trim();
    const state = String(body.state || '').trim();
    const country = String(body.country || 'Nigeria').trim();
    const phone = String(body.phone || '').trim();
    const businessEmail = String(body.businessEmail || '').trim().toLowerCase();
    const website = String(body.website || '').trim();
    const operatingHours = String(body.operatingHours || '24/7').trim();
    const currency = String(body.currency || 'NGN').trim().toUpperCase();
    const taxRate = Number(body.taxRate ?? 7.5);
    const serviceChargeRate = Number(body.serviceChargeRate ?? 5.0);
    const defaultClosingTime = String(body.defaultClosingTime || '00:00').trim();
    const timezone = String(body.timezone || 'Africa/Lagos').trim();
    const logoUrl = String(body.logoUrl || '').trim();
    const branchCount = Math.max(1, Math.min(20, Number(body.branchCount || 1)));

    const ownerName = String(body.ownerName || '').trim();
    const ownerEmail = String(body.ownerEmail || '').trim().toLowerCase();
    const ownerPhone = String(body.ownerPhone || phone).trim();
    const ownerPassword = String(body.ownerPassword || '');
    const planCode = body.planCode ? String(body.planCode).trim() : '';
    const promoCode = body.promoCode ? String(body.promoCode).trim() : '';
    const activateTrial = body.activateTrial === true || !planCode;

    if (!businessName || !address || !city || !ownerName || !ownerEmail || ownerPassword.length < 6) {
      return NextResponse.json(
        {
          error:
            'Business name, address, city, owner name, owner email, and owner password (min 6 chars) are required.',
        },
        { status: 400 }
      );
    }

    const db = await getDb();
    const existingUser = await db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(ownerEmail);
    if (existingUser) {
      return NextResponse.json({ error: 'An account with this owner email already exists.' }, { status: 409 });
    }

    const baseSlug = slugify(businessName) || 'hospitality-business';
    const existingSlug = await db.prepare(`SELECT id FROM businesses WHERE slug = ?`).get(baseSlug);
    const slug = existingSlug ? `${baseSlug}-${Math.random().toString(36).slice(2, 6)}` : baseSlug;

    const businessId = newId('biz');
    const primaryBranchId = newId('br');
    const ownerUserId = newId('usr');
    const ownerEmployeeId = newId('emp');

    const defaultServices: string[] = [];
    if (['Hotels', 'Resorts', 'Guest houses', 'Hospitality businesses with multiple departments'].includes(category)) {
      defaultServices.push('Accommodation', 'Dining', 'Bar & Drinks');
    } else if (category === 'Restaurants') {
      defaultServices.push('Fine Dining', 'Takeaway');
    } else if (category === 'Bars' || category === 'Clubs' || category === 'Lounges') {
      defaultServices.push('Bar & Drinks', 'VIP Lounge');
    } else {
      defaultServices.push('Hospitality Services');
    }

    await withTransaction(async (tx) => {
      await tx
        .prepare(
          `INSERT INTO businesses (id, slug, name, category, currency, tax_rate, service_charge_rate, default_closing_time, timezone)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(businessId, slug, businessName, category, currency, taxRate, serviceChargeRate, defaultClosingTime, timezone);

      await tx
        .prepare(
          `INSERT INTO business_profiles (business_id, logo_url, description, phone, email, website, operating_hours, services_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          businessId,
          logoUrl,
          description,
          phone,
          businessEmail || ownerEmail,
          website,
          operatingHours,
          JSON.stringify(defaultServices)
        );

      for (let i = 0; i < branchCount; i++) {
        const bId = i === 0 ? primaryBranchId : newId('br');
        const bName = i === 0 ? `${city} Main Branch` : `Branch ${i + 1}`;
        const bCode = i === 0 ? 'MAIN-01' : `BR-0${i + 1}`;
        await tx
          .prepare(
            `INSERT INTO branches (id, business_id, name, code, address, city, state, country, phone, timezone, closing_time, is_primary)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            bId,
            businessId,
            bName,
            bCode,
            address,
            city,
            state || city,
            country,
            phone,
            timezone,
            defaultClosingTime,
            i === 0 ? 1 : 0
          );

        const deptSeeds: Array<[string, string]> = [];
        if (['Hotels', 'Resorts', 'Guest houses', 'Hospitality businesses with multiple departments'].includes(category)) {
          deptSeeds.push(['Front Desk & Reception', 'reception'], ['Kitchen', 'kitchen'], ['Bar', 'bar']);
        } else if (category === 'Restaurants') {
          deptSeeds.push(['Kitchen', 'kitchen'], ['Bar & Beverages', 'bar']);
        } else if (category === 'Bars' || category === 'Clubs' || category === 'Lounges') {
          deptSeeds.push(['Main Bar', 'bar'], ['Grill & Kitchen', 'kitchen']);
        } else {
          deptSeeds.push(['Operations Desk', 'events']);
        }

        for (const [dName, dType] of deptSeeds) {
          await tx
            .prepare(
              `INSERT INTO departments (id, business_id, branch_id, name, type, description)
               VALUES (?, ?, ?, ?, ?, ?)`
            )
            .run(newId('dept'), businessId, bId, dName, dType, `${dName} operations`);
        }
      }

      await tx
        .prepare(
          `INSERT INTO users (id, email, phone, password_hash, full_name, portal_type)
           VALUES (?, ?, ?, ?, ?, 'ceo')`
        )
        .run(ownerUserId, ownerEmail, ownerPhone, hashPassword(ownerPassword), ownerName);

      await tx
        .prepare(
          `INSERT INTO employees (id, user_id, business_id, branch_id, department_id, role, employee_code, permissions_json)
           VALUES (?, ?, ?, ?, NULL, 'ceo', 'CEO-001', ?)`
        )
        .run(ownerEmployeeId, ownerUserId, businessId, primaryBranchId, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.ceo));

      await recordAuditLog(tx, {
        businessId,
        branchId: primaryBranchId,
        actorUserId: ownerUserId,
        actorName: ownerName,
        action: 'business_registered',
        entityType: 'business',
        entityId: businessId,
        newValue: { businessName, category, slug, branchCount },
      });
    });

    const subscriptionSetup = await setupSubscriptionOnBusinessRegistration(db, {
      businessId,
      businessName,
      planCode: planCode || undefined,
      promoCode: promoCode || undefined,
      activateTrial,
      actorUserId: ownerUserId,
    });

    const session = await createUserSession({
      userId: ownerUserId,
      businessId,
      branchId: primaryBranchId,
      deviceInfo: req.headers.get('user-agent') || '',
      ipAddress: req.headers.get('x-forwarded-for') || 'local',
    });

    const res = NextResponse.json(
      {
        business: { id: businessId, slug, name: businessName, category, primaryBranchId },
        subscription: subscriptionSetup,
        redirectTo: subscriptionSetup.requiresPayment ? '/manager?tab=subscription' : '/manager',
      },
      { status: 201 }
    );
    res.cookies.set(SESSION_COOKIE_NAME, session.signedCookie, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 72 * 3600,
    });
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
