/** Whether ALLOWED_EMAILS lets this Matter account connect. Unset allows anyone; empty allows no one. */
export function isAllowed(env: { ALLOWED_EMAILS?: string }, email: string | undefined): boolean {
  if (env.ALLOWED_EMAILS === undefined) return true;
  const allowed = env.ALLOWED_EMAILS.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  return !!email && allowed.includes(email.trim().toLowerCase());
}
