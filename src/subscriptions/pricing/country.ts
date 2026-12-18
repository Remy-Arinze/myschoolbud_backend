/**
 * Country codes for pricing. Schools store their country as a name ("Nigeria"), because the
 * country picker saves names; plan prices are keyed by ISO 3166-1 alpha-2 code ("NG").
 * Covers the West African scope the product is open to today (CountrySelector `west-africa`).
 */
const WEST_AFRICA: Record<string, { code: string; currency: string }> = {
  benin: { code: 'BJ', currency: 'XOF' },
  'burkina faso': { code: 'BF', currency: 'XOF' },
  'cabo verde': { code: 'CV', currency: 'CVE' },
  'cape verde': { code: 'CV', currency: 'CVE' },
  "cote d'ivoire": { code: 'CI', currency: 'XOF' },
  'ivory coast': { code: 'CI', currency: 'XOF' },
  gambia: { code: 'GM', currency: 'GMD' },
  'the gambia': { code: 'GM', currency: 'GMD' },
  ghana: { code: 'GH', currency: 'GHS' },
  guinea: { code: 'GN', currency: 'GNF' },
  'guinea-bissau': { code: 'GW', currency: 'XOF' },
  liberia: { code: 'LR', currency: 'LRD' },
  mali: { code: 'ML', currency: 'XOF' },
  mauritania: { code: 'MR', currency: 'MRU' },
  niger: { code: 'NE', currency: 'XOF' },
  nigeria: { code: 'NG', currency: 'NGN' },
  senegal: { code: 'SN', currency: 'XOF' },
  'sierra leone': { code: 'SL', currency: 'SLE' },
  togo: { code: 'TG', currency: 'XOF' },
};

const BY_CODE = new Map(Object.values(WEST_AFRICA).map((v) => [v.code, v]));

/** Where a school with no country on file is priced. */
export const DEFAULT_COUNTRY = 'NG';

function normalise(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // Côte → Cote
    .replace(/[’`]/g, "'")
    .trim()
    .toLowerCase();
}

/** "Nigeria", "nigeria", "NG" → "NG". Unknown or empty → the default country. */
export function countryCode(country: string | null | undefined): string {
  if (!country?.trim()) return DEFAULT_COUNTRY;
  const raw = country.trim();
  if (/^[A-Za-z]{2}$/.test(raw)) {
    const code = raw.toUpperCase();
    return BY_CODE.has(code) ? code : DEFAULT_COUNTRY;
  }
  return WEST_AFRICA[normalise(raw)]?.code ?? DEFAULT_COUNTRY;
}

/** The currency a country is priced in by default (a PlanPrice row can still say otherwise). */
export function defaultCurrency(code: string): string {
  return BY_CODE.get(code.toUpperCase())?.currency ?? 'NGN';
}
