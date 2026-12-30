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
    'Use 493021 to log in',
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
  ])('200,000 characters of %s do not take long', (_name, piece) => {
    const text = piece.repeat(Math.ceil(200_000 / piece.length)).slice(0, 199_990);
    const start = performance.now();
    isHeld('s', text);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
