import { describe, expect, it } from 'vitest';
import { buildGoogleAuthorizationUrl } from './google-drive';

describe('buildGoogleAuthorizationUrl', () => {
  it('builds a Google OAuth consent URL with origin callback and state', () => {
    const url = new URL(
      buildGoogleAuthorizationUrl(
        'instance-drive-client-id',
        'https://app.example.test',
        'state-123',
      ),
    );

    expect(url.origin).toBe('https://accounts.google.com');
    expect(url.pathname).toBe('/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe('instance-drive-client-id');
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example.test/auth/callback');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('state')).toBe('state-123');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent select_account');
  });

  it.each([undefined, 'user@example.test'])(
    'requests only drive.file and account identity scopes with login hint %s',
    (email) => {
      const url = new URL(
        buildGoogleAuthorizationUrl(
          'instance-drive-client-id',
          'https://app.example.test',
          's',
          email,
        ),
      );

      expect(url.searchParams.get('scope')?.split(' ')).toEqual([
        'https://www.googleapis.com/auth/drive.file',
        'https://www.googleapis.com/auth/userinfo.email',
        'https://www.googleapis.com/auth/userinfo.profile',
      ]);
      expect(url.searchParams.get('login_hint')).toBe(email ?? null);
    },
  );

  it('encodes the origin and state safely', () => {
    const url = buildGoogleAuthorizationUrl(
      'instance-drive-client-id',
      'http://localhost:5173',
      'a b&c=d',
    );
    const parsed = new URL(url);

    expect(parsed.searchParams.get('state')).toBe('a b&c=d');
    expect(parsed.searchParams.get('redirect_uri')).toBe('http://localhost:5173/auth/callback');
  });
});
