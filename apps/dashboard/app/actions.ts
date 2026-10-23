'use server';

import { redirect } from 'next/navigation';
import { getPool } from '@nightshift/core/db';
import { createWriteClient } from '@nightshift/core/github';
import { approvalTarget, labelTriage, postApproved, recordApproval } from '@nightshift/core/review';
import { auth0, isAllowed } from '@/lib/auth0';

async function maintainer(): Promise<string> {
  const session = await auth0.getSession();
  if (!session) redirect('/login?returnTo=/review');
  if (!isAllowed(session.user)) throw new Error('not allowed');
  return session.user.email ?? session.user.sub!;
}

const reviewUrl = (night: string, msg: string, id?: number) =>
  `/review?night=${encodeURIComponent(night)}&msg=${encodeURIComponent(msg)}${id ? `#t-${id}` : ''}`;

/** Back to the report, scrolled to the item that was acted on. */
function back(night: string, msg: string, id?: number): never {
  redirect(reviewUrl(night, msg, id));
}

const isRedirect = (err: unknown) => Boolean((err as { digest?: string })?.digest?.startsWith('NEXT_REDIRECT'));

function ids(form: FormData) {
  return { id: Number(form.get('triageId')), night: String(form.get('night') ?? '') };
}

export async function approveAction(form: FormData) {
  const actor = await maintainer();
  const { id, night } = ids(form);
  try {
    // The hash of the full draft the page rendered: if the draft changed since, the approval is refused.
    await recordApproval(getPool(), { triageId: id, action: 'approve', shownHash: String(form.get('hash')), actor });
  } catch (err) {
    back(night, `Not approved: ${(err as Error).message}`, id);
  }
  back(night, `Approved #${id}. Nothing is posted until you press Post.`, id);
}

export async function editAction(form: FormData) {
  const actor = await maintainer();
  const { id, night } = ids(form);
  try {
    await recordApproval(getPool(), { triageId: id, action: 'edit', finalText: String(form.get('text') ?? ''), actor });
  } catch (err) {
    back(night, `Edit not saved: ${(err as Error).message}`, id);
  }
  back(night, `Edited and approved #${id}.`, id);
}

export async function skipAction(form: FormData) {
  const actor = await maintainer();
  const { id, night } = ids(form);
  await recordApproval(getPool(), { triageId: id, action: 'skip', actor });
  back(night, `Skipped #${id}.`, id);
}

/** One tap: "Right" agrees with the model's bucket; "Wrong" records the maintainer's. Feeds `nightshift eval`. */
export async function labelAction(form: FormData) {
  const actor = await maintainer();
  const { id, night } = ids(form);
  const verdict = form.get('verdict') === 'wrong' ? 'wrong' : 'right';
  let bucket = '';
  try {
    ({ bucket } = await labelTriage(getPool(), {
      triageId: id,
      verdict,
      bucket: String(form.get('bucket') ?? ''),
      reason: String(form.get('reason') ?? ''),
      labeller: actor,
    }));
  } catch (err) {
    back(night, `Not labelled: ${(err as Error).message}`, id);
  }
  back(night, `Labelled #${id} as ${bucket}.`, id);
}

export async function postAction(form: FormData) {
  const actor = await maintainer();
  const { id, night } = ids(form);
  let url = '';
  try {
    const t = await approvalTarget(getPool(), id);
    if (!t.writable) back(night, `${t.repo} is read-only. Nightshift never posts there.`, id);

    // Token Vault: a short-lived GitHub token for this one request. No GitHub token is stored in this app.
    let token: string;
    try {
      ({ token } = await auth0.getAccessTokenForConnection({ connection: 'github' }));
    } catch {
      // Not connected yet (or the grant was revoked): connect now and come back to this item. Nothing is posted
      // on the way back; the maintainer presses Post again, so the approval click stays the only trigger.
      const returnTo = reviewUrl(night, `GitHub connected. Press Post on #${id} to publish it.`, id);
      redirect(`/auth/connect?connection=github&returnTo=${encodeURIComponent(returnTo)}`);
    }
    url = await postApproved(getPool(), createWriteClient(t.repo, token), { triageId: id, actor });
  } catch (err) {
    if (isRedirect(err)) throw err;
    back(night, `Not posted: ${(err as Error).message}`, id);
  }
  back(night, `Posted: ${url}`, id);
}
