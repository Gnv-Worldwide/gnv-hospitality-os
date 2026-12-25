#!/usr/bin/env node
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { bootstrapRootAdmin } from '../src/lib/auth/root-bootstrap.ts';

async function main() {
  if (process.env.ALLOW_ROOT_ADMIN_BOOTSTRAP !== 'true') {
    console.error(
      'Refusing Root Admin bootstrap: set ALLOW_ROOT_ADMIN_BOOTSTRAP=true explicitly in a trusted operator session.'
    );
    process.exit(1);
  }

  const email = (process.env.ROOT_ADMIN_EMAIL || '').trim();
  const fullName = (process.env.ROOT_ADMIN_NAME || '').trim();
  const phone = (process.env.ROOT_ADMIN_PHONE || '').trim();
  let password = process.env.ROOT_ADMIN_PASSWORD || '';

  const rl = !email || !fullName || !password ? readline.createInterface({ input, output }) : null;
  try {
    const resolvedEmail = email || (await rl.question('Root Admin Email: ')).trim();
    const resolvedName = fullName || (await rl.question('Root Admin Full Name: ')).trim();
    if (!password && rl) {
      password = await rl.question('Root Admin Strong Password (>=12 chars, upper/lower/digit/symbol): ');
    }

    const res = await bootstrapRootAdmin({
      email: resolvedEmail,
      fullName: resolvedName,
      phone,
      password,
      requireInitialPasswordChange: process.env.ROOT_REQUIRE_PASSWORD_CHANGE === 'true',
    });

    console.log('\nRoot Admin bootstrapped successfully.');
    console.log('User ID:', res.userId);
    console.log('Email:', res.email);
    console.log('Role:', res.role);
    console.log('\nEnroll TOTP Authenticator App NOW (Google Authenticator / Microsoft Authenticator):');
    console.log('OTPAUTH URI:', res.totp.otpauthUri);
    console.log('Manual Base32 Key:', res.totp.base32Secret);
    console.log('One-Time Recovery Codes (store offline safely):');
    for (const code of res.totp.recoveryCodes) {
      console.log('  -', code);
    }
  } finally {
    rl?.close();
  }
}

main().catch((err) => {
  console.error('Root Admin bootstrap failed:', err?.message || err);
  process.exit(1);
});
