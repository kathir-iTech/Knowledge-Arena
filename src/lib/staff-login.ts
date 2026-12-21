export const STAFF_EMAIL_DOMAIN = 'quorena.app';
export const LEGACY_STAFF_EMAIL_DOMAIN = 'knowledgearena.app';

export function mapStaffIdToEmail(input: string, domain: string = STAFF_EMAIL_DOMAIN): string {
  if (input.includes('@')) return input;
  return `${input}@${domain}`;
}
