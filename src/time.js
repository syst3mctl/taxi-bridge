// Pickup times. Callers speak in the service area's local time and the voice
// model writes that wall-clock time down, so a time without a timezone is read
// as local time, never as the server's (UTC).

const ISO = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

function offsetMs(utcMs, timeZone) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23",
      year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric",
    }).formatToParts(utcMs).map((x) => [x.type, Number(x.value)]),
  );
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(utcMs / 1000) * 1000;
}

// "2027-01-05T17:00" -> Date, or null when it is not a full date and time.
// A numeric offset is honoured. "Z" is read as local time on purpose: models
// append it out of habit to the time the caller said ("5 PM" -> "17:00Z").
export function parseLocalTime(text, timeZone) {
  const m = ISO.exec(text);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map((v) => Number(v ?? 0));
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const w = new Date(wall);
  // Date.UTC rolls 30 February over to March; refuse such dates instead.
  if (w.getUTCMonth() !== mo - 1 || w.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) return null;
  const suffix = m[7];
  if (suffix && suffix.toUpperCase() !== "Z") {
    const sign = suffix[0] === "-" ? -1 : 1;
    const digits = suffix.slice(1).replace(":", "");
    return new Date(wall - sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2))) * 60_000);
  }
  // Second pass settles times close to a daylight-saving change.
  const guess = wall - offsetMs(wall, timeZone);
  return new Date(wall - offsetMs(guess, timeZone));
}

// "Tuesday, January 5 at 5:00 PM", for the agent to read out.
export function speakTime(value, timeZone) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const day = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", month: "long", day: "numeric" }).format(d);
  const time = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(d).replace(/\s/g, " ");
  return `${day} at ${time}`;
}
