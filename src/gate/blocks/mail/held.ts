// Which mail never reaches the reader, because it looks like a sign-in code, password reset,
// account recovery or security alert (R73.2). It holds in doubt. Odd wording, other languages
// and disguise get through.

const MAX_LENGTH = 200_000;
/** How far a word may stand from what makes it suspect. */
const NEAR = 60;
/** The same for words for signing in: less, as ordinary mail has them in its footer. */
const SIGN_IN_NEAR = 28;
/** Room for the number itself, so that one that starts in reach is seen whole. */
const ROOM = 12;

/** Letters of other alphabets that look like the Latin ones below them. */
const LOOK_ALIKE = 'аеорсхуіѕјкԁαονικρɡı';
const LATIN = 'aeopcxyisjkdaovikpgi';
const LOOK_ALIKES = new RegExp(`[${LOOK_ALIKE}]`, 'g');

// Written as folded text reads: lower case and without accents. Spaces are single.
const PHRASES = new RegExp(
  [
    // English
    '(verification|security|sign[- ]?(in|on)|log[- ]?in|one[- ]?time|authentication|access|confirmation) ?-?(code|password|passcode|pin)',
    'passcode|\\botp\\b|\\b2fa\\b|two[- ]?factor|(two|2)[- ]step',
    'password[- ]?reset|reset (your |the |my )?password|account[- ]recovery|recover (your |the )?account',
    'new (sign|log)[- ]?(in|on)|new device|security alert|suspicious (activity|sign|log)',
    'verify (your )?(e-?mail|account|identity)|confirm (your )?(identity|e-?mail)',
    'unusual (sign|log|activity)|(sign|log)[- ]?in (link|attempt)',
    'verification link|magic link|requested to automatically forward',
    // German, also with "ae" for "ä"
    '(bestae?tigungs|sicherheits|verifizierungs|anmelde|einmal|zugangs)[- ]?(code|pin|passwort|kennwort)',
    'zwei[- ]?faktor|(passwort|kennwort)[- ]?zurue?ck|konto[- ]?wiederherstellung|neue anmeldung',
    'sicherheits(warnung|hinweis|meldung)|verdae?chtige (aktivitae?t|anmeldung)',
    'bestae?tigen sie ihre? (identitae?t|e-?mail)|magische[rn]? link|anmeldelink',
    // French
    'code (de )?(verification|securite|connexion|confirmation)|(code|mot de passe) a usage unique',
    'double authentification|deux facteurs|recuperation (de |du )?(votre )?compte|nouvelle connexion',
    'alerte de securite|activite suspecte|(verifiez|confirmez) votre (adresse|e-?mail|identite|compte)',
    'lien (magique|de connexion)',
    // Spanish
    'codigo (de )?(verificacion|seguridad|acceso|confirmacion|inicio)|de un solo uso',
    '(dos|2) (factores|pasos)|recuperacion de (la |tu |su )?cuenta|nuevo inicio de sesion',
    'alerta de seguridad|actividad sospechosa|(verifica|confirma) (tu|su) (correo|e-?mail|cuenta|identidad)',
    'enlace magico',
    // Italian
    "codice (di )?(verifica|sicurezza|accesso|conferma)|monouso|due fattori|recupero (dell'? ?)?account",
    'nuovo accesso|avviso di sicurezza|attivita sospetta|link magico',
    '(verifica|conferma) (il tuo|la tua) (indirizzo|account|e-?mail|identita)',
  ].join('|'),
);

const PASSWORD = /password|passwort|kennwort|mot de passe|contrasena|parola d'ordine/g;
const CHANGE =
  /reset|chang|forg[oe]t|\bnew\b|temporary|zurue?ck|(ae|a)nder|vergessen|\bneue?[snmr]?\b|temporae?r|vorlae?ufig|reinitialis|modifi|oubli|nouveau|temporaire|provisoire|restablec|cambi|olvid|nuev[oa]|temporal|provisional|reimposta|dimentic|nuov[oa]|temporane|provvisori/;

/** Google's form of a code, which needs no word beside it. */
const GOOGLE_CODE = /\bg-\p{Nd}{4,8}/u;

const CODE_WORD = /code|codigo|codice|\bkode?\b|\bpin\b|otp\b/g;

const DIGITS = [
  '(?<!\\p{Nd})\\p{Nd}{4,8}(?!\\p{Nd})',
  // Split in two, in pairs or into single digits.
  '(?<!\\p{Nd})\\p{Nd}{3}[ \\p{Pd}_·.]\\p{Nd}{3}(?!\\p{Nd})',
  '(?<!\\p{Nd})\\p{Nd}{2}(?:[ \\p{Pd}_·]\\p{Nd}{2}){1,2}(?!\\p{Nd})',
  '(?<!\\p{Nd})\\p{Nd}(?:[ \\p{Pd}_·]\\p{Nd}){3}',
].join('|');
const NUMBER = new RegExp(DIGITS, 'u');

/** In the folded text, with its capitals. Also capitals and digits mixed. */
const CODE = new RegExp(
  `${DIGITS}|(?<![A-Za-z0-9])(?=[A-Z]{0,7}[0-9])(?=[0-9]{0,7}[A-Z])[A-Z0-9]{6,8}(?![A-Za-z0-9])`,
  'u',
);

const SIGN_IN = new RegExp(
  [
    '\\b(?:log|sign)(?:s|g?ed|g?ing)?[- ]?(?:in|on)(?:to)?\\b|authenticat|verif',
    'anmeld|anzumelden|einlogg|einzulogg|\\blogg(?:e|en|t)\\b|melden? (?:sie )?(?:sich|dich)\\b',
    'connexion|connect(?:e|er|ez)\\b|identifiez',
    'iniciar? (?:de )?sesion|inicio de sesion|\\bingres(?:a|ar|e)\\b|acced(?:a|e|er|i|ere)\\b',
    '\\bacces(?:s?o)\\b|autentic',
  ].join('|'),
  'g',
);

/** Numbers of ordinary mail: amounts, dates, a ZIP. Only beside words for signing in. */
const NOT_A_CODE = new RegExp(
  [
    '(?:[$€£¥₹]|\\b(?:usd|eur|gbp|chf)\\b) ?\\d+(?:[.,]\\d+)*',
    '(?<![\\d.,])\\d+(?:[.,]\\d{3})*(?:[.,]\\d\\d(?![.,]?\\d)| ?(?:[$€£¥₹]|(?:usd|eur|gbp|chf)\\b))',
    '(?<!\\d)(?:\\d\\d?([./-])\\d\\d?\\1(?:19|20)\\d\\d|20\\d\\d-\\d\\d-\\d\\d)(?!\\d)',
    // A year after a month, also with the day between, or after a copyright sign.
    '(?:\\b(?:jan|feb|fev|mar|apr|avr|abr|may|mai|mag|jun|jui|giu|jul|lug|aug|aou|ago|sep|set|oct|okt|ott|nov|dec|dez|dic|ene|gen)[a-z]*\\.?' +
      '(?: \\d\\d?(?:st|nd|rd|th)?)?|©|\\(c\\)|copyright),? (?:de |del )?20\\d\\d(?!\\d)',
    '\\bzip:? ?\\d{5}(?!\\d)',
  ].join('|'),
  'g',
);

/** NFKC and then without accents and unseen characters, spaces single. */
const fold = (text: string) =>
  text
    .normalize('NFKD')
    .replace(/[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ');

/** True if some `word` has `other` within `reach` characters before or after it. */
function near(text: string, word: RegExp, other: RegExp, original = text, reach = NEAR): boolean {
  for (const { 0: found, index } of text.matchAll(word)) {
    const end = index + found.length;
    const around = [
      original.slice(Math.max(0, index - reach - ROOM), index),
      original.slice(end, end + reach + ROOM),
    ];
    if (around.some((part) => other.test(part))) return true;
  }
  return false;
}

export function isHeld(subject: string, text: string): boolean {
  if (text.length > MAX_LENGTH || subject.length > MAX_LENGTH) return true;
  const folded = fold(`${subject}\n${text}`);
  const lower = folded
    .toLowerCase()
    .replace(LOOK_ALIKES, (letter) => LATIN.charAt(LOOK_ALIKE.indexOf(letter)));
  const unexplained = lower.replace(NOT_A_CODE, (found) => ' '.repeat(found.length));
  return (
    PHRASES.test(lower) ||
    GOOGLE_CODE.test(lower) ||
    near(lower, PASSWORD, CHANGE) ||
    near(lower, CODE_WORD, CODE, folded) ||
    near(unexplained, SIGN_IN, NUMBER, unexplained, SIGN_IN_NEAR)
  );
}
