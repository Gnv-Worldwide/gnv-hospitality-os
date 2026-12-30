import { NextRequest, NextResponse } from 'next/server';
import { getDb, newId, nowIso, withTenantTransaction } from '@/lib/db/client';
import { requireCeoSession, requireSession } from '@/lib/auth/session';
import { recordAuditLog } from '@/lib/domain/audit';
import { validateCeoDateOfBirth } from '@/lib/domain/ceo-birthdays';
import { DomainError, handleApiError, parseBoundedJson } from '@/lib/utils/format';

/**
 * Authorized CEO Self-Profile endpoint (strictly scoped to verified business owner / CEO).
 * Full Date of Birth lives in dedicated `ceo_birthday_profiles` and is isolated by both
 * backend CEO session enforcement and PostgreSQL row-level security (`app.current_user_id` + `owner_user_id`).
 */
export async function GET(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const session = await requireCeoSession(rawSession, db);

    const payload = await withTenantTransaction(
      session.businessId,
      async (tx) => {
        const userRow = (await tx
          .prepare(
            `SELECT u.id, u.full_name, u.email, u.phone, u.email_verified,
                    b.id AS business_id, b.name AS business_name,
                    cbp.date_of_birth,
                    COALESCE(cbp.birthday_greetings_enabled, 1) AS birthday_greetings_enabled,
                    bec.suppressed AS contact_suppressed,
                    bec.allow_marketing AS contact_allow_marketing,
                    bec.allow_product_updates AS contact_allow_product_updates
             FROM businesses b
             JOIN users u ON u.id = b.owner_user_id
             LEFT JOIN ceo_birthday_profiles cbp
               ON cbp.business_id = b.id AND cbp.user_id = u.id
             LEFT JOIN business_email_contacts bec
               ON bec.business_id = b.id AND LOWER(bec.email) = LOWER(u.email)
             WHERE b.id = ? AND u.id = ?
             LIMIT 1`
          )
          .get(session.businessId, session.userId)) as
          | {
              id: string;
              full_name: string;
              email: string;
              phone: string;
              email_verified: number;
              business_id: string;
              business_name: string;
              date_of_birth: string | null;
              birthday_greetings_enabled: number;
              contact_suppressed: number | null;
              contact_allow_marketing: number | null;
              contact_allow_product_updates: number | null;
            }
          | undefined;

        if (!userRow) {
          throw new DomainError('CEO owner profile not found for this business.', 404, 'CEO_PROFILE_NOT_FOUND');
        }

        const latestGreeting = (await tx
          .prepare(
            `SELECT id, celebration_year, celebration_date, status, sent_at, last_error, updated_at
             FROM ceo_birthday_greetings
             WHERE business_id = ? AND user_id = ?
             ORDER BY celebration_year DESC, updated_at DESC
             LIMIT 1`
          )
          .get(session.businessId, session.userId)) as Record<string, unknown> | undefined;

        const dob = String(userRow.date_of_birth || '').trim() || null;
        const birthdayEnabled = Number(userRow.birthday_greetings_enabled ?? 1) === 1;
        const contactSuppressed = Number(userRow.contact_suppressed ?? 0) === 1;
        const marketingOptOut =
          userRow.contact_allow_marketing !== null && Number(userRow.contact_allow_marketing) === 0;

        return {
          profile: {
            userId: userRow.id,
            businessId: userRow.business_id,
            businessName: userRow.business_name,
            fullName: userRow.full_name,
            email: userRow.email,
            phone: userRow.phone || '',
            dateOfBirth: dob,
            needsDateOfBirth: !dob,
            birthdayGreetingsEnabled: birthdayEnabled,
            emailVerified: Number(userRow.email_verified ?? 0) === 1,
            communicationPreferences: {
              birthdayGreetingsEnabled: birthdayEnabled,
              marketingOptOut,
              contactSuppressed,
              effectiveDeliveryEnabled: birthdayEnabled && !marketingOptOut && !contactSuppressed,
            },
          },
          latestGreeting: latestGreeting || null,
        };
      },
      { userId: session.userId }
    );

    return NextResponse.json(payload);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const rawSession = await requireSession(req);
    const db = await getDb();
    const session = await requireCeoSession(rawSession, db);
    const body = await parseBoundedJson<Record<string, unknown>>(req, 16 * 1024);

    let normalizedDob: string | undefined;
    if (body.dateOfBirth !== undefined) {
      const dobCheck = validateCeoDateOfBirth(body.dateOfBirth);
      if (!dobCheck.valid) {
        throw new DomainError(dobCheck.error, 400, 'INVALID_CEO_DATE_OF_BIRTH');
      }
      normalizedDob = dobCheck.normalizedDate;
    }

    const hasGreetingToggle = typeof body.birthdayGreetingsEnabled === 'boolean';
    const nextGreetingEnabled = hasGreetingToggle ? (body.birthdayGreetingsEnabled ? 1 : 0) : undefined;

    if (normalizedDob === undefined && nextGreetingEnabled === undefined) {
      throw new DomainError(
        'Provide a valid dateOfBirth (YYYY-MM-DD) or birthdayGreetingsEnabled preference to update.',
        400,
        'NO_CHANGES'
      );
    }

    const updated = await withTenantTransaction(
      session.businessId,
      async (tx) => {
        const existing = (await tx
          .prepare(
            `SELECT u.id, u.full_name, u.email,
                    cbp.date_of_birth,
                    COALESCE(cbp.birthday_greetings_enabled, 1) AS birthday_greetings_enabled
             FROM businesses b
             JOIN users u ON u.id = b.owner_user_id
             LEFT JOIN ceo_birthday_profiles cbp
               ON cbp.business_id = b.id AND cbp.user_id = u.id
             WHERE b.id = ? AND u.id = ? AND u.portal_type = 'ceo'
             LIMIT 1`
          )
          .get(session.businessId, session.userId)) as
          | {
              id: string;
              full_name: string;
              email: string;
              date_of_birth: string | null;
              birthday_greetings_enabled: number;
            }
          | undefined;

        if (!existing) {
          throw new DomainError('CEO owner profile not found for this business.', 404, 'CEO_PROFILE_NOT_FOUND');
        }

        const finalDob = normalizedDob !== undefined ? normalizedDob : String(existing.date_of_birth || '').trim();
        const finalGreetingEnabled =
          nextGreetingEnabled !== undefined
            ? nextGreetingEnabled
            : Number(existing.birthday_greetings_enabled ?? 1);
        const now = nowIso();

        await tx
          .prepare(
            `INSERT INTO ceo_birthday_profiles (id, business_id, user_id, date_of_birth, birthday_greetings_enabled, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (user_id) DO UPDATE SET
               business_id = excluded.business_id,
               date_of_birth = excluded.date_of_birth,
               birthday_greetings_enabled = excluded.birthday_greetings_enabled,
               updated_at = excluded.updated_at`
          )
          .run(newId('cbp'), session.businessId, existing.id, finalDob, finalGreetingEnabled, now, now);

        await recordAuditLog(tx, {
          businessId: session.businessId,
          actorUserId: session.userId,
          actorName: session.fullName,
          action: 'ceo_birthday_profile_updated',
          entityType: 'ceo_birthday_profile',
          entityId: existing.id,
          previousValue: {
            hasDateOfBirth: Boolean(String(existing.date_of_birth || '').trim()),
            birthdayGreetingsEnabled: Number(existing.birthday_greetings_enabled ?? 1) === 1,
          },
          newValue: {
            hasDateOfBirth: Boolean(finalDob),
            birthdayGreetingsEnabled: finalGreetingEnabled === 1,
          },
        });

        return {
          userId: existing.id,
          businessId: session.businessId,
          fullName: existing.full_name,
          email: existing.email,
          dateOfBirth: finalDob || null,
          needsDateOfBirth: !finalDob,
          birthdayGreetingsEnabled: finalGreetingEnabled === 1,
        };
      },
      { userId: session.userId }
    );

    return NextResponse.json({
      ok: true,
      profile: updated,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
