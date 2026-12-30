import { describe, expect, test } from 'vitest';
import { isHeld } from '../src/gate/blocks/mail/held.ts';

const held = (text: string) => isHeld('Hello', text);

describe('mail that is held back from the reader (R73.2)', () => {
  test.each([
    'Your verification code is 493 021',
    'Use G-482913 to sign in',
    'Reset your password: click below',
    'Ihr Bestätigungscode lautet 5521',
    'Votre code de sécurité : 118822',
    'Tu código de un solo uso es 7741',
    'Il tuo codice di verifica è 009312',
    'New sign-in on Windows',
    'alex@example.com has requested to automatically forward mail to your address. Confirmation code: 123456789',
  ])('%s', (text) => expect(held(text)).toBe(true));

  test.each([
    'Your one-time passcode is on its way',
    'Enter your OTP to continue',
    'Two-factor authentication was turned off',
    'Start account recovery here',
    'Security alert for your account',
    'We noticed suspicious activity',
    'Please verify your email',
    'Please confirm your identity',
    'Here is your magic link',
    'Your sign-in link',
    'Unusual sign-in activity',
    'Ihr Passwort zurücksetzen',
    'Neue Anmeldung in Ihrem Konto',
    'Sicherheitswarnung: neues Gerät',
    'Bitte bestaetigen Sie Ihre E-Mail',
    'Réinitialisation de votre mot de passe',
    'Nouvelle connexion à votre compte',
    'Vérifiez votre adresse e-mail',
    'Restablece tu contraseña',
    'Alerta de seguridad',
    'Reimposta la tua password',
    'Nuovo accesso al tuo account',
  ])('a phrase: %s', (text) => expect(held(text)).toBe(true));

  test.each([
    'Your password has been changed',
    'I forgot my password again',
    'Here is a temporary password for the portal',
    'Ihr Kennwort wurde geändert',
    'Mot de passe oublié ?',
    'Tu nueva contraseña',
    'Password dimenticata?',
  ])('a password next to a change: %s', (text) => expect(held(text)).toBe(true));

  test.each([
    'Code: 4821',
    'Your PIN is 99-12-07',
    'code 123 456',
    'code 123-456',
    'code 493.021',
    'PIN 12 34',
    'code 4 9 3 0 2 1',
    'code\n4\n9\n3\n0',
    'code 49 30 21',
    'code 493 021 2027',
    'Use code A7F3K9 now',
    'kod: 5521',
    '5521 is your code',
    'code ١٢٣٤٥٦',
    'code ４９３０２１',
    'code 𝟒𝟗𝟑𝟎𝟐𝟏',
  ])('a code next to a number: %j', (text) => expect(held(text)).toBe(true));

  test.each([
    'Your veri\u200Bfication co\u00ADde',
    'Your vеrificаtion cоde', // Cyrillic letters
    'ＶＥＲＩＦＩＣＡＴＩＯＮ　ＣＯＤＥ',
    'Your verification\r\n\t  code',
    'Ihr Bestatigungscode',
    'c\u200Bode 55\u200B21',
    'co\u0301de 5521',
  ])('disguises that are seen through: %j', (text) => expect(held(text)).toBe(true));

  test('a number that starts in reach of the word is seen whole', () => {
    expect(held(`code ${'x'.repeat(57)} 493021`)).toBe(true);
    expect(held(`code ${'x'.repeat(80)} 493021`)).toBe(false);
  });

  test.each([
    'Use 493021 to log in',
    'Login: 493021',
    'Enter 4821 to sign in',
    'Your log-in number is 493 021',
    'Signing in? Type 49 30 21',
    'Type 4 9 3 0 to log on',
    '493-021 lets you log into your account',
    'To sign in, enter this number: 493021',
    'Use 4821 to authenticate',
    '4821 verifies it is you',
    'Gib 4821 ein, um dich anzumelden',
    'Melden Sie sich mit 493021 an',
    'Zum Einloggen: 493021',
    'Logge dich mit 493021 ein',
    'Saisissez 493021 pour vous connecter',
    'Connexion : 118822',
    'Usa 4821 para iniciar sesión',
    'Ingresa 4821 para acceder',
    'Inserisci 493021 per accedere',
    'Accedi con 009312',
    'Login: 2027',
    'Enter 2031 to sign in',
    'To continue signing in to your account, please enter the number below\n\n493021',
    'Zur Anmeldung geben Sie bitte folgende Zahl ein: 493021',
  ])('a number next to words for signing in: %s', (text) => expect(held(text)).toBe(true));

  test('the reach of words for signing in is small', () => {
    expect(held(`log in ${'x'.repeat(40)} 493021`)).toBe(true);
    expect(held(`log in ${'x'.repeat(55)} 493021`)).toBe(false);
    expect(held(`493021 ${'x'.repeat(55)} log in`)).toBe(false);
  });

  test.each([
    'Total $1284. Log in to pay',
    'Total 1284.00. Log in to pay',
    'Total 1.284,00. Log in to pay',
    'Total 1284 EUR. Log in to pay',
    'Due 14.01.2027. Log in to pay',
    'Due 2027-01-14. Log in to pay',
    'Due January 14, 2027. Log in to pay',
    'Fällig am 14. Januar 2027. Jetzt anmelden',
    'Échéance le 14 février 2027. Connectez-vous',
    'Vence el 14 de enero de 2027. Iniciar sesión',
    'Scadenza 14 gennaio 2027. Accedi',
    '© 2027 City Power. Log in',
    'ZIP 90210. Log in to your account to pay',
    'Read our blog in 2027, 4821 readers did',
  ])('an amount, date or ZIP beside them is no code: %s', (text) => expect(held(text)).toBe(false));

  const footer = '\n\nLog in to your account to pay. https://example.com/account';
  test.each([
    'Your bill of $64.00 is due on January 14',
    'Dentist Tuesday at 10:30, ZIP 90210',
    'City Power: your statement for December 2026 is ready. Amount due: $1,284.00 by January 14, 2027.',
    'Smile Dental: your cleaning is on Tuesday, January 19 at 10:30, 12 Elm Street.',
    'Your table for 4 is booked for 21.01.2027 at 19:00. See you soon.',
    'Your parcel arrives Thursday between 9:00 and 12:00.',
    'Parents evening at Oak School: Wednesday, February 3, 2027, 18:30, room 12.',
    'Water bill: 48,20 EUR, due 2027-02-01.',
    'Flight LH 455 departs January 22 at 14:05 from gate B12.',
    'Your gym membership renews on 1 February 2027 for €29.90.',
    'Library: two books are due on Friday, 8 January.',
    'Piano lesson moved to Monday 4 pm. Fee $45 as usual.',
  ])('an ordinary mail with a footer passes: %s', (text) =>
    expect(held(text + footer)).toBe(false),
  );

  // Known losses, kept here so that they are seen: a number right beside the footer.
  test.each([
    'Amount due: $80.00. Account number 884213',
    'Questions? Call 555-0134.',
    'Acme Water, Springfield, IL 62704',
    'Your order number is 20931',
  ])('an ordinary mail that is held: %s', (text) => expect(held(text + footer)).toBe(true));

  test('the subject counts too, and the whole text', () => {
    expect(isHeld('Your verification code', 'See inside')).toBe(true);
    expect(held(`${'nothing here. '.repeat(2000)} password reset`)).toBe(true);
  });

  test.each([
    'Your bill of $64.00 is due on January 14',
    'Dentist Tuesday at 10:30, ZIP 90210',
    'Your shopping list for 2027',
    'The code of conduct is attached. See you in the new year.',
    'Dress code is smart. Doors 19:00',
    'Invoice 2027-0042, total 1,234.50 EUR',
  ])('harmless mail passes: %s', (text) => expect(held(text)).toBe(false));

  // A known loss, kept here so that it is seen.
  test('a booking code is held', () => expect(held('Booking code 884213')).toBe(true));

  // Not promised (A80): these get through.
  test.each([
    'Your v e r i f i c a t i o n code',
    'Your verification c0de',
    'Type four-nine-three-zero to get in',
    'Ваш код подтверждения 493021',
    'code: abcd-efgh',
    'code a7f3k9',
  ])('a disguise that gets through: %s', (text) => expect(held(text)).toBe(false));

  test('a text over 200,000 characters is held', () => {
    expect(held('a '.repeat(100_000))).toBe(false);
    expect(held(`${'a '.repeat(100_000)}a`)).toBe(true);
  });

  test.each([
    ['digits', '1'],
    ['spaced digits', '1 '],
    ['pairs', '11 '],
    ['code', 'code '],
    ['password', 'password '],
    ['capitals', 'AAAAAAA '],
    ['spaces', ' '],
    ['hidden', '\u200B'],
    ['marks', 'a\u0301'],
    ['wide', '\uFDFA'],
    ['dashes', 'e-'],
    ['sign-in words', 'login '],
    ['amounts', '1,000'],
    ['months', 'jan '],
    ['signs', '$1 '],
  ])('200,000 characters of %s do not take long', (_name, piece) => {
    const text = piece.repeat(Math.ceil(200_000 / piece.length)).slice(0, 199_990);
    const start = performance.now();
    isHeld('s', text);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
