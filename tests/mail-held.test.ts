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

  // Two mails per kind and language: code, reset, recovery, alert, sign-in link, confirmation.
  test.each([
    [
      'Your Microsoft account single-use code',
      'Please use the following single-use code for your account: 482913',
    ],
    ['482913 is your Acme code', 'Enter this to continue. It expires in 10 minutes.'],
    ['Reset your Netflix password', 'Tap the button to choose a new one.'],
    [
      '[GitHub] Please reset your password',
      'We heard that you lost your password. Use this link within 3 hours.',
    ],
    [
      'Recover your Google Account',
      'We received a request to get back into alex@example.com. Continue below.',
    ],
    [
      'Account recovery request',
      'Your request to restore access to your account is being reviewed.',
    ],
    [
      'Did you just log in near Berlin, Germany?',
      'We noticed a login from a browser you do not usually use.',
    ],
    [
      'Your Apple Account was used to sign in',
      'A sign-in happened on an iPad. If this was you, you can ignore this email.',
    ],
    ['Sign in to Slack', 'Click the button below to sign in. This link expires in 30 minutes.'],
    ['Your link for Medium', 'Click the button below to sign in https://example.com/l/abc'],
    ['Confirm your account', 'Thanks for joining. Press the button to finish.'],
    ['Verify your device', 'To keep your account safe, approve this laptop.'],
    ['Ihre TAN für die Überweisung', 'Ihre TAN ... 482913'],
    ['Amazon: Ihr Einmalkennwort', 'Geben Sie dieses Kennwort ein: 482913'],
    ['Passwort zurücksetzen', 'Klicken Sie auf den Link, um ein neues Passwort zu vergeben.'],
    ['Setze dein Passwort zurück', 'Du hast angefragt, dein Passwort neu zu setzen.'],
    ['Stellen Sie Ihr Google-Konto wieder her', 'Wir haben eine Anfrage erhalten.'],
    ['Zugang wiederherstellen', 'So können Sie Ihr Konto wiederherstellen.'],
    ['Sicherheitshinweis', 'Ein neues Gerät angemeldet: Windows-PC in Hamburg.'],
    ['Waren Sie das?', 'Jemand hat sich gerade in Ihrem Konto angemeldet.'],
    ['Dein Anmelde-Link', 'Klicke auf den Button, um dich anzumelden.'],
    [
      'Bei Notion anmelden',
      'Klicken Sie auf die Schaltfläche unten, um sich anzumelden. Der Link ist 10 Minuten gültig.',
    ],
    ['Bestätige dein Konto', 'Nur noch ein Klick.'],
    ['Bitte bestätigen Sie Ihre E-Mail-Adresse', 'Erst dann ist die Registrierung fertig.'],
    ['Votre code de vérification', 'Saisissez 482913 pour continuer.'],
    ['482913 est votre code Acme', 'Ne le partagez avec personne.'],
    ['Réinitialisez votre mot de passe', 'Cliquez sur le lien ci-dessous.'],
    ['Mot de passe oublié', 'Choisissez-en un nouveau.'],
    ['Récupérez votre compte Google', 'Nous avons reçu une demande.'],
    ['Récupération de compte', 'Votre demande est en cours.'],
    ['Est-ce bien vous ?', 'Un nouvel appareil s’est connecté à votre compte.'],
    ['Nouvelle connexion détectée', 'Depuis un ordinateur Windows à Lyon. Ce n’était pas vous ?'],
    ['Votre lien de connexion', 'Valable 15 minutes.'],
    ['Connectez-vous à Slack', 'Cliquez sur le bouton ci-dessous pour vous connecter.'],
    ['Confirmez votre compte', 'Encore une étape.'],
    ['Vérification de votre adresse e-mail', 'Merci de confirmer votre adresse.'],
    ['Tu código de verificación', 'Introduce 482913 para continuar.'],
    ['482913 es tu código de Acme', 'No lo compartas.'],
    ['Restablece tu contraseña', 'Haz clic en el enlace.'],
    ['Cambio de contraseña solicitado', 'Pulsa el botón para crear una nueva.'],
    ['Recupera tu cuenta de Google', 'Hemos recibido una solicitud.'],
    ['Recuperación de la cuenta', 'Tu solicitud está en curso.'],
    ['¿Has sido tú?', 'Se ha iniciado sesión en tu cuenta desde un dispositivo nuevo.'],
    ['Nuevo dispositivo conectado', 'Alguien ha accedido a tu cuenta desde Madrid.'],
    ['Tu enlace para iniciar sesión', 'Caduca en 15 minutos.'],
    ['Inicia sesión en Notion', 'Haz clic en el botón de abajo para iniciar sesión.'],
    ['Confirma tu cuenta', 'Solo falta un paso.'],
    ['Verifica tu dirección de correo electrónico', 'Para terminar el registro.'],
    ['Il tuo codice di verifica', 'Inserisci 482913 per continuare.'],
    ['482913 è il tuo codice Acme', 'Non condividerlo.'],
    ['Reimposta la password', 'Fai clic sul link.'],
    ['Password dimenticata', 'Creane una nuova.'],
    ['Recupera il tuo account Google', 'Abbiamo ricevuto una richiesta.'],
    ['Recupero account', 'La tua richiesta è in corso.'],
    ['Sei stato tu?', 'Un nuovo dispositivo ha eseguito l’accesso al tuo account.'],
    ['Nuovo accesso rilevato', 'Da un computer Windows a Milano. Non sei stato tu?'],
    ['Il tuo link di accesso', 'Scade tra 15 minuti.'],
    ['Accedi a Slack', 'Fai clic sul pulsante qui sotto per accedere.'],
    ['Conferma il tuo account', 'Manca solo un passaggio.'],
    ['Verifica il tuo indirizzo email', 'Per completare la registrazione.'],
  ])('a mail about signing in: %s | %s', (subject, text) =>
    expect(isHeld(subject, text)).toBe(true),
  );

  // One for each rule, with nothing else in it that would hold the mail.
  test.each([
    'Please activate your new account',
    'Confirm it\u2019s you',
    'Get back into your Google Account',
    'Someone has just logged into your profile',
    'If this wasn\u2019t you, act now',
    'An unrecognised device was seen',
    'Your account has been locked',
    'Follow this link to securely log in',
    'Here is your link to sign in',
    'Sign in here. It expires in 15 minutes.',
    'Anmelden: nur 10 Minuten gültig',
    'Ihre TAN folgt',
    'pushTAN wurde eingerichtet',
    'TAN: 482913',
    'Aktivieren Sie Ihr neues Konto',
    'So stellen Sie den Zugang wieder her',
    'Warst du das?',
    'Ihr Konto wurde gesperrt',
    'Ungewöhnliche Anmeldung',
    'Tippe auf den Knopf zum Einloggen',
    'Récupérer mon compte',
    'Activez votre nouveau compte',
    'Ce n\u2019était pas vous ?',
    'Appuyez sur ce bouton pour la connexion',
    'Recuperar su cuenta',
    'Active su nueva cuenta',
    'No fuiste tú',
    'Pulse el enlace para acceder',
    'Tu enlace de acceso',
    'Tu clave: 482913',
    'Attiva il tuo nuovo account',
    'Recupera la tua utenza account',
    'Eri tu?',
    'Premi il pulsante per accedere',
    'Ecco il link per accedere',
    'Use A7F3K9 to log in',
    'Gib A7F3K9 ein, um dich anzumelden',
  ])('held: %s', (text) => expect(held(text)).toBe(true));

  test.each([
    'Approve the sign-in request',
    'Are you trying to log in?',
    'Verify it was you',
    'Your account was accessed from a new location',
    'We locked your account',
    'Anmeldung von einem neuen Browser',
    'Reset instructions',
    'Password assistance',
    'Your access link',
    'Ihr Login-Link',
    'Haz clic en el botón para acceder',
    'Continue without a password',
    'One tap to sign in',
    'Lien pour vous identifier',
    'Enlace para entrar',
    'Konto bestätigen',
    'Activer mon compte',
    'Confirmar cuenta',
    'Verifica email',
  ])('held too: %s', (text) => expect(held(text)).toBe(true));

  test.each([
    'Sign in to Acme',
    'Log in to Acme',
    'Bei Acme einloggen',
    'Connectez-vous à Acme',
    'Inicia sesión en Acme',
    'Accedi a Acme',
  ])('a subject that asks to sign in: %s', (subject) =>
    expect(isHeld(subject, 'Hello')).toBe(true),
  );

  test.each([
    'Please confirm your account number on the cheque',
    'Bitte bestätigen Sie Ihre Kontonummer',
    'This payment link expires in 7 days',
    'Total 1284EUR. Log in to pay',
    'The tan leather sofa arrives Monday',
    'Please confirm your appointment',
  ])('near to a rule, and passes: %s', (text) => expect(held(text)).toBe(false));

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
    ['buttons', 'click '],
    ['klicks', 'klick link '],
    ['confirms', 'confirm your '],
    ['accounts', 'konto '],
    ['someone', 'someone '],
  ])('200,000 characters of %s do not take long', (_name, piece) => {
    const text = piece.repeat(Math.ceil(200_000 / piece.length)).slice(0, 199_990);
    const start = performance.now();
    isHeld('s', text);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('a sentence that asks to sign in', () => {
  test.each([
    'Tap the button below to finish signing in',
    'Click here to sign in',
    'Click here to log in.',
    'Tap below to complete signing in',
    'Use this link and sign in',
    'Finish signing in',
    'Klicken Sie hier, um sich anzumelden',
    'Tippe unten, um die Anmeldung abzuschließen',
    'Hier klicken zum Einloggen',
    'Drücken Sie hier, um sich einzuloggen',
    'Cliquez ici pour vous connecter',
    'Appuyez ci-dessous pour terminer la connexion',
    'Cliquez ici pour vous identifier',
    'Haz clic aquí para iniciar sesión',
    'Toca abajo para terminar de iniciar sesión',
    'Pulsa aquí para acceder.',
    'Haga clic aquí para acceder a su cuenta',
    'Clicca qui per accedere',
    'Tocca qui sotto per completare l’accesso',
    'Clicca qui per entrare nel tuo account',
  ])('%s', (text) => expect(held(text)).toBe(true));
});

describe('a customer number of an Italian bill', () => {
  test.each([
    'Codice cliente: 12345678',
    'Il tuo codice cliente n. 4455667, importo 45,20 euro',
    'Codice contratto 998877',
    'Codice fiscale 12345678901',
  ])('passes: %s', (text) => expect(held(text)).toBe(false));

  test.each([
    'Codice cliente 12345678. Il tuo codice: 493021',
    'Codice cliente: 12345678. Usa il codice 493021',
    'Codice 493021',
    'Accedi con il codice cliente 493021',
    'Codice cliente per accedere: 493021',
    'Codice di verifica cliente 493021',
    'Codice cliente 493 021',
  ])('still held: %s', (text) => expect(held(text)).toBe(true));
});
