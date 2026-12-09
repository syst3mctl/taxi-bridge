// Copy of the server's normalizePhoneE164 (firebase_functions/src/utils/phone.ts),
// so a lookup by phone uses the same key the server stores (client_phone_e164).
const MIN_E164_DIGITS = 8;
const MAX_E164_DIGITS = 15;

function nanp(tenDigits) {
  return /^[2-9]\d{9}$/.test(tenDigits) ? `+1${tenDigits}` : null;
}

export function normalizePhoneE164(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const text = String(raw).trim();
  if (!text) return null;
  const hasPlus = text.startsWith("+");
  let digits = text.replace(/\D/g, "");
  const international = hasPlus || digits.startsWith("00");
  if (!hasPlus && digits.startsWith("00")) digits = digits.slice(2);
  if (!international) {
    if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
    return digits.length === 10 ? nanp(digits) : null;
  }
  if (digits.startsWith("1")) return digits.length === 11 ? nanp(digits.slice(1)) : null;
  if (digits.startsWith("0")) return null;
  if (digits.length < MIN_E164_DIGITS || digits.length > MAX_E164_DIGITS) return null;
  return `+${digits}`;
}
