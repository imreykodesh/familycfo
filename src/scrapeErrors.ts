/**
 * A failed scrape in words: what probably happened and what to do, from the scraper's error type and message
 * (and, when kept, the text that was on the bank's page when it closed). Pure — used by the API and the tests.
 */

export interface ScrapeErrorExplanation {
  /** short Hebrew title */
  title: string;
  /** what to do about it, in Hebrew */
  hint: string;
  /** login = the credentials / the account; site = the bank's site or the network; setup = this computer; unknown */
  kind: 'login' | 'site' | 'setup' | 'otp' | 'unknown';
  /** worth retrying as is */
  retry: boolean;
}

interface Rule { test: (type: string, text: string) => boolean; explain: ScrapeErrorExplanation }

const has = (re: RegExp) => (_: string, text: string) => re.test(text);

/** A bot check's page: Radware Bot Manager (Max) puts `ssk=botmanager_support@radware.com` in the URL and shows an hCaptcha. */
export const isBotCheckUrl = (url: string): boolean => /[?&]ssk=botmanager|radware\.com|perfdrive\.com/i.test(url);
const BOT_CHECK_TEXT = /[?&]ssk=botmanager|radware|perfdrive|you are a bot|לא רובוט/i;
/**
 * The bank's own words for a wrong user / password. Mizrahi says "פרטי ההזדהות שהזנת שגויים", and after repeated
 * failures "לא הצלחנו לזהות אותך. אפשר להתקשר בטלפון …"; the scraper library recognises neither (it waits for its
 * change-password URL and reports a TIMEOUT).
 */
const WRONG_LOGIN_TEXT = /(?:סיסמה|פרטים|פרטי (?:ה)?(?:הזדהות|כניסה|התחברות)|שם משתמש או סיסמה)(?: שהזנת| שהוזנו)? שגוי|לא הצלחנו לזהות אותך|invalid (?:user|password)/i;

/**
 * The failure's real type when the scraper reported something vaguer: the bank's page said the login details are
 * wrong → INVALID_PASSWORD; the page was a bot check → BOT_CHECK. Otherwise the scraper's own type.
 */
export function refineErrorType(errorType: string | null | undefined, pageState?: string | null): string | undefined {
  const type = errorType ?? undefined;
  if (type === 'INVALID_PASSWORD' || type === 'CHANGE_PASSWORD' || type === 'ACCOUNT_BLOCKED' || type === 'LOGIN_SKIPPED') return type;
  if (pageState && WRONG_LOGIN_TEXT.test(pageState)) return 'INVALID_PASSWORD';
  if (pageState && BOT_CHECK_TEXT.test(pageState)) return 'BOT_CHECK';
  return type;
}

// the scraper's own login verdicts first; then message patterns, which explain a GENERIC / EXCEPTION better than its type
const RULES: Rule[] = [
  {
    // the scraper didn't even try: the previous attempt was refused for a wrong password (wrongPasswordBlock)
    test: type => type === 'LOGIN_SKIPPED',
    explain: { kind: 'login', retry: false, title: 'לא ניסינו להתחבר, כדי שהבנק לא יחסום',
      hint: 'בפעם הקודמת הבנק כתב שהסיסמה או שם המשתמש שגויים. התוכנה לא תנסה שוב עד שתעדכנו את הסיסמה: הגדרות ← חשבונות בנק וכרטיסי אשראי ← "עדכון סיסמה". בדקו קודם שהכניסה עובדת באתר הבנק עצמו.' },
  },
  {
    test: type => type === 'INVALID_PASSWORD',
    explain: { kind: 'login', retry: false, title: 'שם משתמש או סיסמה שגויים',
      hint: 'בדקו קודם שהכניסה עובדת באתר הבנק עצמו. החלפתם סיסמה באתר הבנק? עדכנו אותה גם כאן: הגדרות ← חשבונות בנק וכרטיסי אשראי ← "עדכון סיסמה". אל תנסו שוב לפני התיקון: אחרי כמה ניסיונות שגויים הבנק עלול לחסום את המשתמש.' },
  },
  {
    test: type => type === 'CHANGE_PASSWORD',
    explain: { kind: 'login', retry: false, title: 'הבנק מבקש להחליף סיסמה',
      hint: 'היכנסו לאתר הבנק בדפדפן, החליפו סיסמה, ועדכנו את הסיסמה החדשה גם כאן: הגדרות ← חשבונות בנק וכרטיסי אשראי ← "עדכון סיסמה".' },
  },
  {
    test: type => type === 'ACCOUNT_BLOCKED',
    explain: { kind: 'login', retry: false, title: 'המשתמש חסום באתר הבנק',
      hint: 'פנו לבנק או לחברת האשראי כדי לשחרר את החסימה, ורק אחר כך נסו שוב (ניסיונות נוספים עלולים להאריך אותה).' },
  },
  {
    test: (type, text) => type === 'BOT_CHECK' || BOT_CHECK_TEXT.test(text),
    explain: { kind: 'site', retry: true, title: 'האתר ביקש לאשר שאתם לא רובוט',
      hint: 'האתר חוסם דפדפן שנפתח אוטומטית ומציג בדיקת "אני לא רובוט". סמנו "הצג חלון דפדפן בזמן העדכון", לחצו "עדכון נתונים", וכשהחלון של האתר נפתח סמנו בו "אני לא רובוט" (ואם מופיעות תמונות, פתרו אותן). העדכון ממשיך לבד אחרי האישור, והמחשב שומר את האישור לפעמים הבאות.' },
  },
  {
    test: has(/could not find (chrome|chromium|expected browser)|executablePath|browser was not found|failed to launch the browser/i),
    explain: { kind: 'setup', retry: false, title: 'לא נמצא דפדפן Chrome במחשב',
      hint: 'הסריקה פותחת Chrome כדי להתחבר לבנק. התקינו Google Chrome, או הריצו npx puppeteer browsers install chrome.' },
  },
  {
    test: has(/ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ENOTFOUND|EAI_AGAIN|ERR_NETWORK_CHANGED|ECONNRESET|ERR_CONNECTION/i),
    explain: { kind: 'site', retry: true, title: 'בעיית חיבור לאינטרנט',
      hint: 'המחשב לא הצליח להגיע לאתר הבנק. בדקו את החיבור לאינטרנט (או VPN שחוסם), ונסו שוב.' },
  },
  {
    test: has(/\b429\b|too many requests|rate.?limit/i),
    explain: { kind: 'site', retry: true, title: 'האתר חסם זמנית בגלל ריבוי בקשות',
      hint: 'חברת האשראי מגבילה כמה פעמים אפשר להתחבר. חכו כשעה לפני שמנסים שוב, ואל תריצו כמה עדכונים ברצף.' },
  },
  {
    test: has(/captcha|bot detect|access denied|blocked by|forbidden|\b403\b/i),
    explain: { kind: 'site', retry: true, title: 'האתר זיהה גלישה אוטומטית',
      hint: 'נסו שוב עם חלון דפדפן גלוי (SHOW_BROWSER לא מוגדר ל-0), והתחברו פעם אחת ידנית באתר מאותו מחשב.' },
  },
  {
    test: (type, text) => type === 'TWO_FACTOR_RETRIEVER_MISSING' || /otp|sms|קוד אימות|one.?time/i.test(text),
    explain: { kind: 'otp', retry: true, title: 'נדרש קוד אימות (SMS) ולא הוזן',
      hint: 'הבנק שלח קוד אימות. בעדכון הבא הזינו את הקוד בחלון שנפתח ליד כפתור ״עדכון נתונים״ תוך 2 דקות.' },
  },
  {
    test: (type, text) => type === 'TIMEOUT' || /timeout|timed out|navigation.*exceeded/i.test(text),
    explain: { kind: 'site', retry: true, title: 'האתר לא הגיב בזמן',
      hint: 'אתר הבנק איטי או לא זמין כרגע (לפעמים בזמן תחזוקה, בלילה או בסופ״ש). נסו שוב מאוחר יותר.' },
  },
  {
    test: has(/accounts\.json|credentials|no such file|configuration/i),
    explain: { kind: 'setup', retry: false, title: 'בעיה בהגדרות ההתחברות',
      hint: 'בדקו את פרטי הבנק בהגדרות ← חשבונות בנק וכרטיסי אשראי (או בקובץ accounts.json כשמריצים מהקוד).' },
  },
  {
    // our own database refused what was scraped: a bug in the app, not the bank
    test: has(/SqliteError|SQLITE_|constraint failed/i),
    explain: { kind: 'setup', retry: true, title: 'תקלה פנימית בשמירת הנתונים',
      hint: 'הבנק החזיר נתונים שהתוכנה לא ידעה לשמור. זו תקלה בתוכנה ולא בבנק — עדכנו לגרסה חדשה של FamilyCFO.' },
  },
  {
    test: has(/frame was detached|target closed|session closed|browser has disconnected|net::ERR_/i),
    explain: { kind: 'site', retry: true, title: 'החיבור לאתר הבנק נקטע',
      hint: 'הדף של הבנק נסגר או התחלף באמצע הכניסה (קורה לפעמים בעומס או בתחזוקה). נסו שוב בעוד כמה דקות.' },
  },
  {
    test: has(/selector|waiting for|element|cannot read propert|undefined|null/i),
    explain: { kind: 'site', retry: true, title: 'האתר של הבנק השתנה או נטען באופן חלקי',
      hint: 'נסו שוב מאוחר יותר. אם זה חוזר כמה ימים ברצף, כנראה הבנק שינה את האתר — עדכנו לגרסה חדשה של FamilyCFO (שבה הסורק מעודכן).' },
  },
];

/** The screen that fixes a login failure (desktop app): Settings, with the company's login open for editing. */
export const loginFixHref = (company: string) => `/settings?login=${encodeURIComponent(company)}#bank-logins`;

const UNKNOWN: ScrapeErrorExplanation = {
  kind: 'unknown', retry: true, title: 'העדכון נכשל משגיאה לא מזוהה',
  hint: 'נסו שוב. אם זה חוזר, פתחו את ״יומן ותקלות״ ובדקו את השורות האדומות סביב הזמן הזה, או בקשו מהעוזר להסביר.',
};

export function explainScrapeError(errorType: string | null | undefined, errorMessage?: string | null, pageState?: string | null): ScrapeErrorExplanation {
  // the bank's own page text is the best clue for a wrong password or a bot check reported as a timeout / generic error
  const type = (refineErrorType(errorType, pageState) ?? '').toUpperCase();
  const text = `${errorMessage ?? ''}\n${pageState ?? ''}`;
  return RULES.find(r => r.test(type, text))?.explain ?? UNKNOWN;
}
