// Which mail never reaches the reader, because it looks like a sign-in code, password reset,
// account recovery or security alert (R73.2). It holds in doubt. Odd wording, other languages
// and disguise get through.

const MAX_LENGTH = 200_000;
/** How far a word may stand from what makes it suspect. */
const NEAR = 60;
/** The same for words for signing in: less, as ordinary mail has them in its footer. */
const SIGN_IN_NEAR = 40;
/** Room for the number itself, so that one that starts in reach is seen whole. */
const ROOM = 12;

/** Letters of other alphabets that look like the Latin ones below them. */
const LOOK_ALIKE = 'аеорсхуіѕјкԁαονικρɡı';
const LATIN = 'aeopcxyisjkdaovikpgi';
const LOOK_ALIKES = new RegExp(`[${LOOK_ALIKE}]`, 'g');

// Written as folded text reads: lower case and without accents. Spaces are single.
const PHRASES = new RegExp(
  [
    // Codes, resets and first forms of the others.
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

    // Confirming or recovering an account, address or device.
    '(confirm|verify|activate|secure|recover|restore|unlock) (your|the|my) ([\\w-]+ ){0,2}?(account(?! (number|balance))|e-?mail|identity|device)',
    "(confirm|verify) it(['’]?s| was) you|get back into your ([\\w-]+ )?account",
    '(bestae?tig(e|en)|verifizier(e|en)|aktivier(e|en)) (sie )?(deine?n?|ihre?n?) ([\\w-]+ ){0,2}?([\\w-]*konto(?!nummer|stand|auszug)|e-?mail|identitae?t|gerae?t)',
    '(konto|zugang|zugriff)[^.!?]{0,30}wieder ?her',
    '(konto|account|e-?mail(-adresse)?) bestae?tigen',
    '(activer|confirmer|verifier|recuperer) (mon|votre|le|ton) ([\\w-]+ )?compte',
    '(confirmar|verificar|activar) (la |tu |su )?cuenta',
    "(conferma|verifica|attiva) (l['’] ?)?(account|e-?mail)\\b",
    '(recuper(ez|er|e)|confirme[rz]?|verifie[rz]?|activez|validez) (votre|ton|mon) ([\\w-]+ )?(compte|identite|appareil)',
    'verification de (votre|ton) (adresse (e-?mail|electronique)|compte|identite)',
    '(recupera|verifica|confirma|activa|verifique|confirme|active)r? (tu|su) ([\\w-]+ ){0,2}?(cuenta|correo|identidad|dispositivo)',
    '(recupera|verifica|conferma|attiva) (il tuo|la tua|il suo|la sua) ([\\w-]+ )?(account|identita|dispositivo|indirizzo e-?mail)',

    // A new sign-in or device, "was this you?", a closed account.
    "did you (just )?(log|sign)(ed)? ?(in|on)|(was|if) (this|that|it) (was )?(not )?you\\b|wasn['’]?t you",
    '(used to|someone( has)?( just)?) (sign|log)(g?ed)? ?(in|on)|(sign|log)[- ]?in (happened|occurred)',
    'unrecogni[sz]ed (device|sign|log)|account (was|has been) (locked|suspended|compromised)',
    'waren sie das|warst du (das|es)|(neue[sn]?|unbekannte[sn]?) gerae?t|konto (wurde )?(gesperrt|angemeldet)',
    '(unbekannte|ungewoe?hnliche)[rn]? (anmeld|login)',
    "est-ce (bien )?vous\\b|n['’](etait|est) pas vous|nouvel appareil|connecte a votre compte",
    'has sido tu\\b|fuiste tu\\b|ha sido usted|(nuevo dispositivo|dispositivo nuevo)|(iniciado sesion en|accedido a) (tu|su)',
    'sei stato tu|eri tu\\b|nuovo dispositivo|accesso al (tuo|suo) account',

    'approve (the|this|your) (sign|log)[- ]?in|(sign|log)[- ]?in (request|approval)|trying to (sign|log)[- ]?in',
    'accessed from a new|locked your account|anmeldung (von|auf|mit) (einem )?(neuen|unbekannten)',
    'reset instructions|password (assistance|help)',

    // A link or button that signs in.
    'access link|without (a|your) password|(one[- ](tap|click)|tap) to (sign|log)[- ]?in',
    'lien pour vous (identifier|connecter)|enlace para (entrar|acceder)',
    '(click|tap|press|use|follow|select)[^.!?]{0,40}(button|link)[^.!?]{0,40}to (securely )?(log|sign)[- ]?(in|on)',
    'link to (securely )?(sign|log)[- ]?(in|on)',
    '(klick|tipp|drueck)[^.!?]{0,60}(button|schaltflaeche|schaltflache|link|knopf)[^.!?]{0,40}(anzumelden|anmelden|einzuloggen|einloggen)',
    '(anmelde|login)[- ]link',
    '(cliquez|appuyez)[^.!?]{0,60}(bouton|lien)[^.!?]{0,40}(connecter|connexion)',
    '(haz clic|haga clic|pulsa|pulse)[^.!?]{0,60}(boton|enlace)[^.!?]{0,40}(iniciar sesion|acceder)',
    'enlace (para |de )?(iniciar sesion|inicio de sesion|acceso)',
    '(fai clic|clicca|premi|tocca)[^.!?]{0,60}(pulsante|link|bottone)[^.!?]{0,40}acced',
    'link (di |per )(accesso|accedere)',

    // A sentence that says to click or tap in order to sign in.
    '\\b(click|tap|press|use|follow|select|open)\\b[^.!?]{0,60}\\b(to|and) ((securely|finish|complete|continue) )*(log|sign)(g?ing)?[- ]?(in|on)\\b',
    '\\b(finish|complete) (logging|signing) (in|on)\\b',
    '(klick|tipp|drueck|druck)[^.!?]{0,60}(anzumelden|einzuloggen|(zum|um) (anmelden|einloggen)|anmeldung (abzuschlie(ss|ß)en|fortzusetzen))',
    '(cliquez|appuyez|touchez|utilisez|suivez)[^.!?]{0,60}((pour|afin de) (vous )?(connecter|identifier)|(terminer|finaliser|completer|poursuivre) (la |votre )?connexion)',
    '(haz clic|haga clic|pulsa|pulse|toca|toque|usa|use|sigue)[^.!?]{0,60}(para (terminar de |completar el )?(iniciar sesion|(acceder|entrar)( a (tu|su) cuenta)?(?= ?([.!?,;:]|$)))|(completar|terminar) (el )?inicio de sesion)',
    "(clicca|fai clic|premi|tocca|usa|segui)[^.!?]{0,60}(per accedere(?= ?([.!?,;:]|$))|per entrare nel (tuo|suo) account|(completare|terminare) (l['’] ?)?accesso)",

    // Bank numbers for one payment.
    '\\b(ihre?|deine?|your) tan\\b|\\b(m|sms|push|photo|chip)-?tan\\b',
  ].join('|'),
);

/** A subject that asks for nothing but signing in. In a text, footers say the same. */
const SIGN_IN_SUBJECT =
  /^((sign|log)[- ]?in (to|for)\b|bei [\w.-]+ (anmelden|einloggen)\b|connectez-vous\b|inicia sesion\b|accedi a\b)/;

/** How long a sign-in link stays good. Only beside words for signing in. */
const EXPIRY =
  /(expire|valid|gueltig|valable|caduca|expira|valido|scade)[^.!?]{0,20}\b\d+ ?min|\d+ minuten gue?ltig/;

const PASSWORD = /password|passwort|kennwort|mot de passe|contrasena|parola d'ordine/g;
const CHANGE =
  /reset|chang|forg[oe]t|\bnew\b|temporary|zurue?ck|(ae|a)nder|vergessen|\bneue?[snmr]?\b|temporae?r|vorlae?ufig|reinitialis|modifi|oubli|nouveau|temporaire|provisoire|restablec|cambi|olvid|nuev[oa]|temporal|provisional|reimposta|dimentic|nuov[oa]|temporane|provvisori/;

/** Google's form of a code, which needs no word beside it. */
const GOOGLE_CODE = /\bg-\p{Nd}{4,8}/u;

const CODE_WORD = /code|codigo|codice|\bkode?\b|\bpin\b|otp\b|\btan\b|\bclave\b/g;

/** A customer, contract or tax number of an Italian bill, with its label. It is no code. */
const CUSTOMER_NUMBER =
  /\bcodice (?:cliente|contratto|fiscale)(?: n\.?| numero)? ?:? ?\d+(?![\p{Nd} ._·-]*\p{Nd})/giu;
const unlabelled = (text: string) =>
  text.replace(CUSTOMER_NUMBER, (found) => ' '.repeat(found.length));

const DIGITS = [
  '(?<!\\p{Nd})\\p{Nd}{4,8}(?!\\p{Nd})',
  // Split in two, in pairs or into single digits.
  '(?<!\\p{Nd})\\p{Nd}{3}[ \\p{Pd}_·.]\\p{Nd}{3}(?!\\p{Nd})',
  '(?<!\\p{Nd})\\p{Nd}{2}(?:[ \\p{Pd}_·]\\p{Nd}{2}){1,2}(?!\\p{Nd})',
  '(?<!\\p{Nd})\\p{Nd}(?:[ \\p{Pd}_·]\\p{Nd}){3}',
].join('|');
const NUMBER = new RegExp(DIGITS, 'u');

/** Capitals and digits mixed, so for the folded text with its capitals. */
const MIXED = '(?<![A-Za-z0-9])(?=[A-Z]{0,7}[0-9])(?=[0-9]{0,7}[A-Z])[A-Z0-9]{6,8}(?![A-Za-z0-9])';
const MIXED_CODE = new RegExp(MIXED, 'u');
const CODE = new RegExp(`${DIGITS}|${MIXED}`, 'u');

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
  'gi',
);

const blank = (text: string) => text.replace(NOT_A_CODE, (found) => ' '.repeat(found.length));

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

const lowered = (folded: string) =>
  folded.toLowerCase().replace(LOOK_ALIKES, (letter) => LATIN.charAt(LOOK_ALIKE.indexOf(letter)));

export function isHeld(subject: string, text: string): boolean {
  if (text.length > MAX_LENGTH || subject.length > MAX_LENGTH) return true;
  const folded = fold(`${subject}\n${text}`);
  const lower = lowered(folded);
  const unexplained = blank(lower);
  return (
    PHRASES.test(lower) ||
    SIGN_IN_SUBJECT.test(lowered(fold(subject.slice(0, NEAR))).trimStart()) ||
    GOOGLE_CODE.test(lower) ||
    near(lower, PASSWORD, CHANGE) ||
    near(unlabelled(lower), CODE_WORD, CODE, unlabelled(folded)) ||
    near(lower, SIGN_IN, EXPIRY) ||
    near(unexplained, SIGN_IN, NUMBER, unexplained, SIGN_IN_NEAR) ||
    near(unexplained, SIGN_IN, MIXED_CODE, blank(folded), SIGN_IN_NEAR)
  );
}
