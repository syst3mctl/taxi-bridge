// One character outside the basic SMS alphabet makes every segment 70 instead
// of 160 characters, so a stray curly quote doubles the price of a text.
const PLAIN = { "\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"', "\u2013": "-", "\u2014": "-", "\u2026": "...", "\u00a0": " ", "\u202f": " ", "\u2022": "-" };

export function smsText(text, max = 480) {
  let t = String(text)
    .replace(/[\u2018\u2019\u201c\u201d\u2013\u2014\u2026\u00a0\u202f\u2022]/g, (c) => PLAIN[c])
    .replace(/\*\*|__|`/g, "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x0a\x20-\x7e]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
  if (t.length > max) t = `${t.slice(0, max - 3).replace(/\s+\S*$/, "")}...`;
  return t;
}

// A whole message that can only mean "go ahead". Anything longer goes to the
// model, which may still confirm, but see blocksConfirm.
const YES = /^(yes|yeah|yea|yep|yup|y|ok|okay|k|sure|correct|confirm|confirmed|book it|do it|go ahead|sounds good|that'?s right)( (please|thanks|thank you|book it|go ahead|sure|do it))?$/;
const YES_CANCEL = /^(yes|yeah|yep|yup|ok|okay|sure|please)? ?(please )?cancel( (it|my ride|the ride|ride|that))?( please)?$/;

export function isPlainYes(text, action) {
  const t = String(text).toLowerCase().replace(/[\u2019]/g, "'").replace(/[.!,]+/g, " ").replace(/\s+/g, " ").trim();
  return YES.test(t) || (action === "cancel" && YES_CANCEL.test(t));
}

// Signs that a message with a "yes" in it also changes something ("yes but at
// 5", "don't"). The offer must then be made again, not carried out.
export function blocksConfirm(text, action) {
  if (action !== "cancel" && /cancel/i.test(text)) return true;
  return /\d|\b(no|nope|nah|not|but|instead|change|wait|actually|rather|except|until|tomorrow|tonight|today|never ?mind)\b|n['\u2019]?t\b|\?/i.test(String(text));
}
