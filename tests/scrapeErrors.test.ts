import { describe, expect, it } from 'vitest';
import { explainScrapeError, isBotCheckUrl, refineErrorType } from '../src/scrapeErrors.js';
import { recordScrapeRun, wrongPasswordBlock } from '../src/db/ingestRepo.js';
import { testDb } from './helpers.js';

// what the logs kept from real failures (Dec 2026)
const MAX_BOT_URL = 'https://www.max.co.il/7f7c01e221604f25/?ssa=c8605ba4&ssc=https%3A%2F%2Fwww.max.co.il%2Flogin&ssk=botmanager_support@radware.com&ssm=1151';
const MIZRAHI_WRONG = '  URL: https://www.mizrahi-tefahot.co.il/login/index.html#/main/auth-page-he\n'
  + '  Visible text [https://www.mizrahi-tefahot.co.il/login/index.html#/main/auth-page-he]: English כניסה לחשבונך פרטי ההזדהות שהזנת שגויים, באפשרותך לנסות שנית טופס כניסה לחשבונך משתמש סיסמה שכחת / נחסמה סיסמתך? כניסה';
const MIZRAHI_TIMEOUT = 'waiting for url to be /https:\\/\\/www\\.mizrahi-tefahot\\.co\\.il\\/login\\/index\\.html#\\/change(?:-pass|\\/pass-he)$/';

describe('scrape errors in words', () => {
  it('recognises the Radware bot check by its address', () => {
    expect(isBotCheckUrl(MAX_BOT_URL)).toBe(true);
    expect(isBotCheckUrl('https://www.max.co.il/login')).toBe(false);
    expect(isBotCheckUrl('https://www.max.co.il/homepage/personal')).toBe(false);
  });

  it('turns Max\'s "selector not found" on the bot check page into BOT_CHECK', () => {
    expect(refineErrorType('GENERIC', `  URL: ${MAX_BOT_URL}`)).toBe('BOT_CHECK');
    const why = explainScrapeError('GENERIC', 'Waiting for selector `.personal-area > a.go-to-personal-area` failed', `  URL: ${MAX_BOT_URL}`);
    expect(why.title).toBe('האתר ביקש לאשר שאתם לא רובוט');
    expect(why.retry).toBe(true);
  });

  it('turns Mizrahi\'s timeout on a "wrong details" page into a wrong password', () => {
    expect(refineErrorType('TIMEOUT', MIZRAHI_WRONG)).toBe('INVALID_PASSWORD');
    const why = explainScrapeError('TIMEOUT', MIZRAHI_TIMEOUT, MIZRAHI_WRONG);
    expect(why.title).toBe('שם משתמש או סיסמה שגויים');
    expect(why.retry).toBe(false);
  });

  it('reads Mizrahi\'s "could not identify you" page as a wrong password too', () => {
    const page = '  Visible text [https://www.mizrahi-tefahot.co.il/login/index.html#/main/auth-page-he]: English כניסה לחשבונך לא הצלחנו לזהות אותך. אפשר להתקשר בטלפון 0768048860 טופס כניסה לחשבונך משתמש סיסמה';
    expect(refineErrorType('TIMEOUT', page)).toBe('INVALID_PASSWORD');
    expect(explainScrapeError('TIMEOUT', MIZRAHI_TIMEOUT, page).retry).toBe(false);
  });

  it('keeps the scraper\'s own login verdicts and plain timeouts', () => {
    expect(refineErrorType('CHANGE_PASSWORD', MIZRAHI_WRONG)).toBe('CHANGE_PASSWORD');
    expect(refineErrorType('INVALID_PASSWORD', `  URL: ${MAX_BOT_URL}`)).toBe('INVALID_PASSWORD');
    expect(refineErrorType('TIMEOUT', '  URL: https://www.mizrahi-tefahot.co.il/login/index.html#/main/auth-page-he')).toBe('TIMEOUT');
    expect(refineErrorType(undefined, null)).toBeUndefined();
    expect(explainScrapeError('TIMEOUT', MIZRAHI_TIMEOUT).title).toBe('האתר לא הגיב בזמן');
  });

  it('explains a login skipped after a wrong password', () => {
    const why = explainScrapeError('LOGIN_SKIPPED', 'LOGIN_SKIPPED: …');
    expect(why.title).toBe('לא ניסינו להתחבר, כדי שהבנק לא יחסום');
    expect(why.kind).toBe('login');
  });

  it('does not take a login form\'s labels for an error', () => {
    // "שם משתמש או סיסמה" alone is a label, not a complaint
    expect(refineErrorType('TIMEOUT', 'Visible text: שם משתמש או סיסמה כניסה')).toBe('TIMEOUT');
  });
});

describe('a login the bank refused for a wrong password', () => {
  const LOGIN = { company: 'mizrahi', loginId: 'login-1' };
  const fail = (db: ReturnType<typeof testDb>, startedAt: string, pageState = MIZRAHI_WRONG, loginId: string | undefined = 'login-1') =>
    recordScrapeRun(db, { company: 'mizrahi', startedAt, success: false, errorType: 'TIMEOUT', errorMessage: MIZRAHI_TIMEOUT, pageState, loginId });

  it('is skipped until it is saved again', () => {
    const db = testDb();
    expect(wrongPasswordBlock(db, LOGIN)).toBeNull();
    fail(db, '2026-12-10T07:07:48.791Z');
    expect(wrongPasswordBlock(db, LOGIN)).toEqual({ since: '2026-12-10T07:07:48.791Z' });
    // saved before the failure: still the same wrong password
    expect(wrongPasswordBlock(db, { ...LOGIN, updatedAt: '2026-11-15T21:27:47.000Z' })).not.toBeNull();
    // saved after it: try again
    expect(wrongPasswordBlock(db, { ...LOGIN, updatedAt: '2026-12-10T09:00:00.000Z' })).toBeNull();
  });

  it('is tried again after any other result, and per login', () => {
    const db = testDb();
    fail(db, '2026-12-10T07:00:00.000Z');
    recordScrapeRun(db, { company: 'mizrahi', startedAt: '2026-12-11T07:00:00.000Z', success: true, loginId: 'login-1' });
    expect(wrongPasswordBlock(db, LOGIN)).toBeNull();
    // a plain timeout (the site was slow) doesn't block
    fail(db, '2026-12-12T07:00:00.000Z', '  URL: https://www.mizrahi-tefahot.co.il/login/index.html#/main/auth-page-he');
    expect(wrongPasswordBlock(db, LOGIN)).toBeNull();
    // another login of the same company is not blocked by this one
    fail(db, '2026-12-13T07:00:00.000Z', MIZRAHI_WRONG, 'login-2');
    expect(wrongPasswordBlock(db, LOGIN)).toBeNull();
    expect(wrongPasswordBlock(db, { company: 'mizrahi', loginId: 'login-2' })).not.toBeNull();
  });
});
