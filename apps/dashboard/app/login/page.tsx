import { redirect } from 'next/navigation';
import { auth0 } from '@/lib/auth0';
import { GitHubMark, Topbar } from '@/components/Topbar';
import { Logo } from '@/components/Logo';

export const dynamic = 'force-dynamic';

/** Google's "G" (the multicolour mark Google asks sign-in buttons to use). */
function GoogleMark() {
  return (
    <svg viewBox="0 0 48 48" width="16" height="16" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

// Only same-site paths: "/review?night=3" yes; "//evil.example", "/\evil.example", "https://…" no. Resolving against a
// dummy origin catches every form a browser would treat as another host.
function safePath(p: string | undefined): string {
  if (!p) return '/review';
  try {
    const u = new URL(p, 'http://nightshift.invalid');
    return u.origin === 'http://nightshift.invalid' ? u.pathname + u.search + u.hash : '/review';
  } catch {
    return '/review';
  }
}

/**
 * Our own sign-in page. Each button names its Auth0 connection, so /authorize goes straight to GitHub or Google
 * and the Auth0-hosted chooser never shows. Auth0 still does the login; this page only picks the provider.
 */
export default async function Login({ searchParams }: { searchParams: Promise<{ returnTo?: string }> }) {
  const returnTo = safePath((await searchParams).returnTo);
  if (await auth0.getSession()) redirect(returnTo);
  const href = (connection: string) => `/auth/login?connection=${connection}&returnTo=${encodeURIComponent(returnTo)}`;
  return (
    <>
      <Topbar loggedIn={false} allowed={false} hideLogin />
      <main className="center-page">
        <div className="card login-card">
          <Logo size={36} />
          <h1>Maintainer sign in</h1>
          <p>Drafts and approvals are only visible to maintainers on the allowlist.</p>
          <div className="login-options">
            <a className="btn login-btn" href={href('github')}>
              <GitHubMark />
              Continue with GitHub
            </a>
            <a className="btn login-btn" href={href('google-oauth2')}>
              <GoogleMark />
              Continue with Google
            </a>
          </div>
          <p className="fine">
            Nightshift never asks for a GitHub token here. Posting a reply asks GitHub for permission once, the first time
            you press Post.
          </p>
        </div>
      </main>
    </>
  );
}
