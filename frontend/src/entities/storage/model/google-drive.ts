export interface LinkedGoogleAccount {
  id: number;
  accountEmail: string;
  accountPicture?: string;
  rootFolderId?: string;
  status: 'ready' | 'unlinking';
}

const GOOGLE_DRIVE_LINK_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
] as const;

export function buildGoogleAuthorizationUrl(
  clientId: string,
  origin: string,
  state: string,
  email?: string,
): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: `${origin}/auth/callback`,
    response_type: 'code',
    scope: GOOGLE_DRIVE_LINK_SCOPES.join(' '),
    state,
    access_type: 'offline',
    prompt: 'consent select_account',
  });
  if (email) params.set('login_hint', email);
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}
