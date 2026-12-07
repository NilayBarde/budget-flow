/**
 * Reduce a raw card description to the merchant it names, so one merchant rule covers the
 * variants a card issuer prints for the same place. For example, all of these become "hyprn cafe":
 *
 *   "Hyprn Cafe"
 *   "AplPay HYPRN CAFE 65NEW YORK NY"
 *   "HYPRN CAFE 65572    NEW YORK            NY"
 *
 * Every list below comes from descriptions actually stored in the app, not from guesses.
 * The function is deliberately conservative: it only strips text it recognises, and it never
 * returns an empty string (it falls back to the lowercased, whitespace collapsed input).
 */

/**
 * Wallet and point of sale processors printed in front of the merchant. They can stack
 * ("AplPay TST* MARTHAS"), so they are stripped repeatedly. Brand prefixes such as "AMZ*",
 * "UBER *" or "PEACOCK*" are kept because the text after them is an order code, not a merchant.
 */
const PROCESSOR_PREFIXES: RegExp[] = [
  /^aplpay\s+/, // Apple Pay on Amex
  /^tst\*\s*/, // Toast
  /^sq\s*\*\s*/, // Square
  /^py\s*\*\s*/, // PayPal / Braintree point of sale
  /^sp\s+/, // Shopify
  /^grubhub\*\s*/, // Grubhub orders print the restaurant after the star
  /^snack\*\s*/, // Snackpass orders print the restaurant after the star
];

/** Two-letter US state codes (and DC, PR) that close a "merchant city state" description. */
const STATES = new Set(
  (
    'al ak az ar ca co ct de dc fl ga hi id il in ia ks ky la me md ma mi mn ms mo mt ne nv nh nj ' +
    'nm ny nc nd oh ok or pa pr ri sc sd tn tx ut vt va wa wv wi wy'
  ).split(' '),
);

/**
 * Cities seen before a state code in stored descriptions. The issuer often glues the city to a
 * truncated merchant ("HYPRN CAFE 65NEW YORK"), so a city may match without a space before it.
 * Longer names come first so "new york city" wins over "new york".
 */
const CITIES = [
  'new york city', 'long island city', 'east rutherford', 'east rutherfo', 'san francisco', 'los angeles',
  'newport beach', 'holly springs', 'forest hills', 'san clemente', 'mission viejo', 'fort lauderdale',
  'new york', 'brooklyn', 'manhattan', 'queens', 'jamaica', 'astoria', 'flushing', 'elmhurst', 'maspeth',
  'bronx', 'secaucus', 'boston', 'cambridge', 'somerville', 'brookline', 'canton', 'quincy', 'austin',
  'san juan', 'seattle', 'portland', 'denver', 'durham', 'pottsville', 'larchmont', 'irvine',
].sort((a, b) => b.length - a.length);

/** A phone number printed where the city goes, e.g. "(877)263-9300" or "877-8144102". */
const TRAILING_PHONE = /\s*\(?\d{3}\)?[\s-]?\d{3}-?\d{4}$/;

/**
 * A store or reference number closing the merchant: "CHIPOTLE 5059", "TST* REN 00196229",
 * "DUANE READE #". One or two digits are kept, since they are often part of the name ("STUDIO 54",
 * "PIER 17"); a short number glued to the city ("HYPRN CAFE 65NEW YORK") is dropped with the city.
 */
const TRAILING_STORE_NUMBER = /\s+(#\d*|\d{3,})$/;

const collapse = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

const stripLocation = (s: string): string => {
  const match = s.match(/^(.*\S)\s+([a-z]{2})$/);
  if (!match || !STATES.has(match[2])) return s;
  const beforeState = match[1];

  const withoutPhone = beforeState.replace(TRAILING_PHONE, '');
  if (withoutPhone !== beforeState) return withoutPhone;

  for (const city of CITIES) {
    if (!beforeState.endsWith(city)) continue;
    const rest = beforeState.slice(0, -city.length);
    // A city glued to what precedes it ("CAFE 65NEW YORK") takes that number with it: a store number
    return /\S$/.test(rest) ? rest.replace(/\d+$/, '') : rest;
  }
  // Unknown city: keep the text, since stripping a guessed city could merge different merchants.
  return s;
};

export const normalizeMerchantName = (name: string): string => {
  const base = collapse(name);
  let s = base;

  for (let changed = true; changed; ) {
    changed = false;
    for (const prefix of PROCESSOR_PREFIXES) {
      const next = s.replace(prefix, '');
      if (next !== s && next.trim()) {
        s = next;
        changed = true;
      }
    }
  }

  s = stripLocation(s).trim();
  s = s.replace(TRAILING_STORE_NUMBER, '').trim();

  // Anything this short (or empty) carries too little to identify a merchant on its own.
  return s.length >= 3 ? s : base;
};
