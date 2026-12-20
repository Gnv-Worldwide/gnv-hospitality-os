const RESERVED_EMAIL_DOMAINS = new Set(['demo', 'example', 'invalid', 'localhost', 'test']);
const RESERVED_EMAILS = new Set(['guest@hospitality.demo']);
const PLACEHOLDER_LOCAL_PARTS = new Set(['demo', 'placeholder', 'sample']);

export function isPlaceholderPublicSignupEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  if (RESERVED_EMAILS.has(normalized)) return true;

  const separator = normalized.lastIndexOf('@');
  if (separator <= 0 || separator === normalized.length - 1) return true;

  const localPart = normalized.slice(0, separator);
  const domain = normalized.slice(separator + 1);
  const topLevelDomain = domain.split('.').pop() || '';
  return (
    PLACEHOLDER_LOCAL_PARTS.has(localPart) ||
    RESERVED_EMAIL_DOMAINS.has(topLevelDomain) ||
    domain === 'hospitality.demo'
  );
}
