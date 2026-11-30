import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { doubtText, siteDoubt } from '../apps/web/src/lookalike';
import { isSignInPage, visibleText } from '../packages/shared/src/sign-in-pages';
import { plainLabel } from '../packages/bridge/src/login-form';

const saved = ['https://accounts.google.com', 'https://github.com', 'https://dashboard.render.com', 'https://www.bank.co.uk', 'https://x.com', 'https://mine.vercel.app'];
const like = (host: string) => siteDoubt(`https://${host}`, saved)?.like ?? siteDoubt(`https://${host}`, saved)?.reason ?? null;

describe('addresses made to be mistaken for another', () => {
  it.each([
    ['github.com.login-check.example', 'github.com'], ['github-login.com', 'github.com'], ['githup.com', 'github.com'], ['gihtub.com', 'github.com'],
    ['githuub.com', 'github.com'], ['g1thub.com', 'github.com'], ['glthub.com', 'github.com'], ['github.co', 'github.com'], ['mygithubaccount.com', 'github.com'], ['octo.github.io', 'github.com'],
    ['accounts-google.com', 'google.com'], ['go0gle.com', 'google.com'], ['google.com.example.net', 'google.com'], ['gooogle.com', 'google.com'], ['sites.google.com', 'google.com'],
    ['appleid-verify.com', 'apple.com'], ['app1e.com', 'apple.com'], ['appleid.example.org', 'apple.com'],
    ['dashboard-render.com', 'dashboard.render.com'], ['render.io', 'dashboard.render.com'], ['rencler.com', null], ['dashboard.rendar.com', 'dashboard.render.com'], ['login.x.com.example.net', 'x.com'],
    ['xn--gthub-cta.com', 'github.com'], ['xn--80ak6aa92e.com', 'letters'], ['1.2.3.4', 'number'],
  ])('%s', (host, expected) => { expect(like(host)).toBe(expected); });

  it.each(['github.com', 'gist.github.com', 'github.blog', 'accounts.google.com', 'www.google.co.uk', 'myaccount.google.com', 'appleid.apple.com', 'icloud.com', 'dashboard.render.com', 'render.com', 'api.render.com',
    'www.bank.co.uk', 'online.bank.co.uk', 'x.com', 'mine.vercel.app', 'other.vercel.app', 'gitlab.com', 'pineapple.com', 'example.com', 'vercel.com', 'linear.app', 'login.microsoftonline.com', 'auth0.com', 'console.aws.amazon.com', 'supabase.com', 'openai.com', 'claude.ai', 'another.co.uk'])('leaves %s alone', host => { expect(like(host)).toBeNull(); });

  it('leaves this computer alone, and a site the owner saved a login for', () => {
    expect(siteDoubt('http://127.0.0.1:4000', saved)).toBeNull();
    expect(siteDoubt('http://localhost:4000', saved)).toBeNull();
    expect(siteDoubt('https://githup.com', [...saved, 'https://githup.com'])).toBeNull();
    expect(siteDoubt('', saved)).toBeNull();
    expect(doubtText(siteDoubt('https://githup.com', saved)!)).toEqual({ title: 'This is not github.com', text: expect.stringContaining('githup.com') });
  });

  it('asks for a login only on a provider\'s sign-in pages', () => {
    for (const url of ['https://github.com/login', 'https://github.com/login?client_id=1&return_to=%2Flogin%2Foauth', 'https://github.com/session', 'https://github.com/sessions/two-factor/app', 'https://github.com/sessions/verified-device', 'https://accounts.google.com/v3/signin/identifier', 'https://accounts.google.com/o/oauth2/v2/auth', 'https://appleid.apple.com/auth/authorize', 'https://idmsa.apple.com/appleauth/auth/authorize/signin', 'https://dashboard.render.com/anything']) expect(isSignInPage(url), url).toBe(true);
    // Other people's words on the provider's own site, and the pages where a code lets someone else's device in.
    for (const url of ['https://github.com/evil/repo/issues/new', 'https://github.com/login/device', 'https://github.com/login/oauth/authorize?client_id=1', 'https://github.com/settings/tokens', 'https://github.com/loginx', 'https://accounts.google.com/o/oauth2/device/usercode', 'https://accounts.google.com/o/oauth2/v2/device', 'https://appleid.apple.com/account', 'https://github.com./login/device', 'https://accounts.google.com./o/oauth2/device/usercode', '', 'javascript:1']) expect(isSignInPage(url), url).toBe(false);
  });

  it('keeps a page\'s own words out of the form', () => {
    for (const [kind, label] of [['email', 'Email address'], ['username', 'Username or email address'], ['username', 'Email or phone'], ['username', 'Customer number'], ['email', 'E-mail *']] as const) expect(plainLabel(kind, label)).toBe(label.replace(/ \*$/, ''));
    for (const label of ['Your GitHub password', 'Email, required by Keep Safe', 'Card number', 'PIN', 'Email or your bank card PIN', 'x'.repeat(60), '']) expect(plainLabel('username', label)).toBe('Username');
    expect(plainLabel('password', 'Bank PIN')).toBe('Password');
    expect(plainLabel('otp', 'Text this code to 555')).toBe('Verification code');
  });

  it('drops characters that change how text reads without being seen', () => {
    expect(visibleText('Sign in to \u202emoc.buhtig\u202c\u200b now\n\u0007ok')).toBe('Sign in to moc.buhtig now ok');
    expect(visibleText('Zażółć 日本 \u{1F469}\u200d\u{1F4BB}')).toBe('Zażółć 日本 \u{1F469}\u200d\u{1F4BB}');
  });

  it('holds no such characters in its own source', async () => {
    const hidden = /[\u00ad\u061c\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
    for (const root of ['apps/web/src', 'apps/web/public', 'packages', 'tests', 'bin', 'scripts']) {
      for (const name of await readdir(root, { recursive: true })) {
        if (!/\.(?:ts|tsx|js|mjs)$/.test(name) || /node_modules|dist/.test(name)) continue;
        expect(hidden.test(await readFile(join(root, name), 'utf8')), name).toBe(false);
      }
    }
  });
});
