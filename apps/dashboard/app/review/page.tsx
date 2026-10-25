import { createHash } from 'node:crypto';
import { Ban, Check, ChevronRight, CircleCheck, CircleDashed, CircleDot, CircleX, Copy, Eye, FileDiff, FlaskConical, GitMerge, GitPullRequest, Hourglass, MessageCircleQuestion, TriangleAlert, User } from 'lucide-react';
import { redirect } from 'next/navigation';
import { auth0, githubConnected, isAllowed } from '@/lib/auth0';
import { listNights, nightItems, type DashItem } from '@/lib/data';
import { Topbar } from '@/components/Topbar';
import { Toc } from '@/components/Toc';
import { LocalTime } from '@/components/LocalTime';
import { NightMenu } from '@/components/NightMenu';
import { approveAction, editAction, labelAction, postAction, skipAction } from '../actions';

export const dynamic = 'force-dynamic';

const hash = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 12);
const OWN_REPO = 'AbdulWasih05/nightshift';
const DRAFT_BUCKETS = ['DUPLICATE', 'SPAM_OR_SLOP', 'OUT_OF_SCOPE', 'NEEDS_TESTS_OR_INFO'];
const iso = (d: Date) => new Date(d).toISOString();

export default async function Review({ searchParams }: { searchParams: Promise<{ night?: string; msg?: string }> }) {
  const session = await auth0.getSession();
  if (!session) redirect('/login?returnTo=/review');
  if (!isAllowed(session.user)) return <Denied user={session.user} />;

  const { night, msg } = await searchParams;
  const linked = await githubConnected();
  const nights = await listNights();
  const current = nights.find((n) => String(n.id) === night) ?? nights.find((n) => n.status !== 'running') ?? nights[0];
  const items = current ? await nightItems(current.id) : [];
  const human = items.filter((i) => i.bucket === 'NEEDS_HUMAN');
  const drafts = items.filter((i) => DRAFT_BUCKETS.includes(i.bucket) && i.draft_reply);
  const trivial = items.filter((i) => i.bucket === 'TRIVIAL_SAFE');
  const other = items.filter((i) => !human.includes(i) && !drafts.includes(i) && !trivial.includes(i));
  const nightId = String(current?.id ?? '');
  const labelled = items.filter((i) => i.label_bucket).length;

  const sections = [
    ['summary', 'Summary'],
    ['needs-you', `Needs you (${human.length})`],
    ['drafts', `Drafted replies (${drafts.length})`],
    ['trivial', `Trivial and safe (${trivial.length})`],
    ...(other.length ? [['other', `Classified, no draft (${other.length})`]] : []),
  ];

  return (
    <>
      <Topbar loggedIn allowed current="review" githubLinked={linked} />
      <div className="doc">
        <Toc items={sections.map(([id, title]) => ({ id: id!, title: title! }))} />

        <article className="doc-main">
          <p className="kicker">Triage report</p>
          <h1 className="doc-title">{current ? `Night ${current.id}` : 'No nights yet'}</h1>
          <p className="doc-subtitle">
            Nothing was posted, labelled or closed without you. Partner repositories are read-only; replies can only be posted to{' '}
            <code>{OWN_REPO}</code>, after you approve the exact text.
          </p>

          <div className="night-picker">
            <NightMenu nights={nights.map((n) => ({ id: n.id, started_at: iso(n.started_at), trigger: n.trigger, status: n.status }))} current={current?.id ?? null} />
            {current && (
              <p className="night-when">
                Ran <LocalTime iso={iso(current.started_at)} />
                {current.finished_at ? (
                  <>
                    {' '}to <LocalTime iso={iso(current.finished_at)} />
                  </>
                ) : (
                  ' · still running'
                )}{' '}
                · prompt {current.prompt_version}
              </p>
            )}
          </div>

          <details className="guide" open>
            <summary>How to read this page</summary>
            <p className="guide-lede">
              Overnight, a local model read every new pull request and issue and sorted each one into a pile. Nothing it
              decided has touched GitHub. Work through it top to bottom:
            </p>
            <ol className="guide-steps">
              <li>
                <strong>Needs you</strong>: items that need a maintainer&apos;s judgement. Open them on GitHub; the grey tags under
                each title are facts (diff size, CI, a possible duplicate), not the model&apos;s opinion.
              </li>
              <li>
                <strong>Drafted replies</strong>: the model wrote an answer, such as asking for tests or pointing at a duplicate.
                Read it, then Approve, Edit or Skip. Nothing is sent until you press Post, and only on {OWN_REPO}.
              </li>
              <li>
                <strong>Trivial and safe</strong>: small changes with nothing alarming in them. A quick look and a merge.
              </li>
            </ol>
            <p className="guide-foot">
              Each card also asks <em>Was the model right?</em> Your Right or Wrong is saved only here, to measure how often
              the model gets it right. It never changes anything on GitHub.
            </p>
          </details>

          {msg && (
            <p className="flash" role="status">
              {msg}
            </p>
          )}

          {current && (
            <>
              <section className="section" id="summary">
                <h2>Summary</h2>
                <div className="stats">
                  <Stat value={human.length} label="need you" />
                  <Stat value={drafts.length} label="drafted replies waiting" />
                  <Stat value={trivial.length} label="trivial and safe" />
                  <Stat value={items.length} label="triaged this night" />
                </div>
                {items.length > 0 && (
                  <div className="label-progress" role="status">
                    <div className="label-progress-bar" aria-hidden="true">
                      <span style={{ width: `${Math.round((labelled / items.length) * 100)}%` }} />
                    </div>
                    <span>
                      <strong>
                        {labelled}/{items.length}
                      </strong>{' '}
                      checked by you this night. Those answers are how the model&apos;s accuracy is measured.
                    </span>
                  </div>
                )}
              </section>

              <Group
                id="needs-you"
                title="Needs you"
                intro="The model could not settle these, or they touch design, security or a lot of code. Each card's first line says what to do next."
                items={human}
                night={nightId}
                linked={linked}
                empty="Nothing needs you from this night."
              />
              <Group
                id="drafts"
                title="Drafted replies"
                intro="A reply is written and waiting. Approve, edit or skip it. On partner repositories this is practice only: they are read-only, so nothing is ever posted there."
                items={drafts}
                night={nightId}
                linked={linked}
                empty="No drafted replies."
              />
              <Group
                id="trivial"
                title="Trivial and safe"
                intro="Under 40 changed lines, with nothing alarming. A rule checks the size, so the model cannot call a big change trivial."
                items={trivial}
                night={nightId}
                linked={linked}
                empty="Nothing trivial this night."
              />
              {other.length > 0 && (
                <Group
                  id="other"
                  title="Classified, no draft"
                  intro="Sorted into a pile, but no reply was drafted."
                  items={other}
                  night={nightId}
                  linked={linked}
                  empty=""
                />
              )}
            </>
          )}
        </article>
      </div>
    </>
  );
}

function Stat({ value, label }: { value: number; label: string }) {
  return (
    <div className="stat">
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
    </div>
  );
}

function Group({
  id,
  title,
  intro,
  items,
  night,
  empty,
  linked,
}: {
  id: string;
  title: string;
  intro: string;
  items: DashItem[];
  night: string;
  empty: string;
  linked: boolean;
}) {
  return (
    <section className="section" id={id}>
      <h2>
        {title} ({items.length})
      </h2>
      <p className="section-intro">{intro}</p>
      {items.length ? (
        <ol className="rows">
          {items.map((it) => (
            <Item key={it.triage_id} it={it} night={night} linked={linked} />
          ))}
        </ol>
      ) : (
        <p className="empty">{empty}</p>
      )}
    </section>
  );
}

function Hidden({ it, night }: { it: DashItem; night: string }) {
  return (
    <>
      <input type="hidden" name="triageId" value={it.triage_id} />
      <input type="hidden" name="night" value={night} />
    </>
  );
}

// Rules from packages/core/src/triage/contract.ts prefix the model's reason when they overrule it. Split them so
// the reader sees our rule and the model's reasoning separately.
const RULES: { re: RegExp; label: (m: RegExpMatchArray) => string }[] = [
  { re: /^model said trivial but the diff is (\d+) lines: /, label: (m) => `"Trivial and safe" means under 40 changed lines; this diff has ${m[1]}.` },
  { re: /^model said trivial but the diff size is unknown: /, label: () => 'A pull request of unknown size is never "trivial and safe".' },
  { re: /^model said duplicate without citing a candidate: /, label: () => 'A duplicate must cite one of the candidates actually offered.' },
  { re: /^model said spam with fewer than two tells: /, label: () => 'Spam or slop needs two independent tells.' },
];

function splitReason(reason: string): { rule: string | null; model: string } {
  for (const r of RULES) {
    const m = reason.match(r.re);
    if (m) return { rule: r.label(m), model: reason.slice(m[0].length) };
  }
  return { rule: null, model: reason };
}

const BADGE: Record<string, { label: string; tone: string }> = {
  NEEDS_HUMAN: { label: 'Needs you', tone: 'amber' },
  NEEDS_TESTS_OR_INFO: { label: 'Needs tests or info', tone: 'blue' },
  DUPLICATE: { label: 'Duplicate', tone: 'purple' },
  TRIVIAL_SAFE: { label: 'Trivial and safe', tone: 'green' },
  SPAM_OR_SLOP: { label: 'Spam or slop', tone: 'gray' },
  OUT_OF_SCOPE: { label: 'Out of scope', tone: 'gray' },
};

const I = { size: 14, strokeWidth: 1.75, 'aria-hidden': true } as const;

const DAY = 86_400_000;
const days = (d: Date) => Math.max(0, Math.floor((Date.now() - new Date(d).getTime()) / DAY));
const ago = (n: number) => (n === 0 ? 'today' : n < 60 ? `${n} d ago` : n < 730 ? `${Math.round(n / 30)} mo ago` : `${(n / 365).toFixed(1)} yr ago`);

type Dup = DashItem['duplicates'][number];

/** The duplicate the model cited: the first offered candidate it names as #N, else the closest candidate. */
function citedDuplicate(it: DashItem): Dup | null {
  const text = [it.reason, it.draft_reply ?? '', ...(it.evidence ?? [])].join(' ');
  return it.duplicates?.find((d) => new RegExp(`#${d.number}\\b`).test(text)) ?? it.duplicates?.[0] ?? null;
}

type Step = { verb: string; Icon: typeof Eye; tone: 'act' | 'quick' | 'wait' | 'review' };

/** One verb per card, from the bucket and the facts. These are rules; the model only picked the bucket. */
function nextStep(it: DashItem, dup: Dup | null): Step {
  if (it.posted_url) return { verb: 'Waiting on author', Icon: Hourglass, tone: 'wait' };
  switch (it.bucket) {
    case 'DUPLICATE':
      return { verb: dup ? `Close as duplicate of #${dup.number}` : 'Close as duplicate', Icon: Copy, tone: 'act' };
    case 'NEEDS_TESTS_OR_INFO':
      return { verb: it.kind === 'pr' && it.has_tests === false ? 'Ask for tests' : 'Ask for info', Icon: MessageCircleQuestion, tone: 'act' };
    case 'TRIVIAL_SAFE':
      return { verb: 'Quick merge check', Icon: GitMerge, tone: 'quick' };
    case 'SPAM_OR_SLOP':
      return { verb: 'Decline as spam', Icon: Ban, tone: 'act' };
    case 'OUT_OF_SCOPE':
      return { verb: 'Decline as out of scope', Icon: Ban, tone: 'act' };
    default:
      return { verb: it.parse_ok ? 'Review' : 'Review: the model could not decide', Icon: Eye, tone: 'review' };
  }
}

/** Short chip text for a rule override; the full sentence is the chip's tooltip and sits in "Model's reasoning". */
function ruleChip(reason: string): string {
  const m = reason.match(/^model said trivial but the diff is (\d+) lines: /);
  if (m) return `rule: model said trivial, diff is ${m[1]} lines`;
  if (/^model said trivial but the diff size is unknown: /.test(reason)) return 'rule: trivial needs a known diff size';
  if (/^model said duplicate without citing a candidate: /.test(reason)) return 'rule: duplicate cited no candidate';
  if (/^model said spam with fewer than two tells: /.test(reason)) return 'rule: spam needs two tells';
  return 'rule override';
}

/** Evidence chips: facts from GitHub (the collector) and our rules, never the model's prose. */
function Chips({ it, path, dup, rule }: { it: DashItem; path: string; dup: Dup | null; rule: string | null }) {
  const chips: React.ReactNode[] = [
    <a key="ref" className="chip chip-ref" href={`https://github.com/${it.repo}/${path}/${it.number}`} target="_blank" rel="noreferrer">
      {it.repo}#{it.number}
    </a>,
  ];
  if (rule)
    chips.push(
      <span key="rule" className="chip chip-warn" title={rule}>
        <TriangleAlert {...I} />
        {ruleChip(it.reason)}
      </span>,
    );
  if (it.kind === 'pr') {
    if (it.draft)
      chips.push(
        <span key="draft" className="chip">
          draft PR
        </span>,
      );
    if (it.additions !== null)
      chips.push(
        <span key="diff" className="chip">
          <FileDiff {...I} />
          <span className="add">+{it.additions}</span> <span className="del">−{it.deletions ?? 0}</span>
          {it.files_changed !== null && (
            <span className="dim">
              · {it.files_changed} file{it.files_changed === 1 ? '' : 's'}
            </span>
          )}
        </span>,
      );
    // Only the missing case is worth a chip; "has tests" is the normal state.
    if (it.has_tests === false)
      chips.push(
        <span key="tests" className="chip chip-bad">
          <FlaskConical {...I} />
          no tests
        </span>,
      );
    if (it.ci_status && it.ci_status !== 'none') {
      const CI = it.ci_status === 'success' ? CircleCheck : it.ci_status === 'failure' ? CircleX : CircleDashed;
      chips.push(
        <span key="ci" className={`chip ${it.ci_status === 'success' ? 'chip-ok' : it.ci_status === 'failure' ? 'chip-bad' : ''}`}>
          <CI {...I} />
          CI {it.ci_status === 'success' ? 'passing' : it.ci_status === 'failure' ? 'failing' : 'pending'}
        </span>,
      );
    }
  }
  if (it.bucket === 'DUPLICATE' && dup)
    chips.push(
      <a
        key="dup"
        className="chip chip-link"
        href={`https://github.com/${it.repo}/${path}/${dup.number}`}
        target="_blank"
        rel="noreferrer"
        title={`${dup.title} (${dup.why})`}
      >
        <Copy {...I} />
        dup of #{dup.number}
        {dup.similarity !== null && <span className="dim">· {Number(dup.similarity).toFixed(2)}</span>}
      </a>,
    );
  // "First-time contributor" only for PRs: an issue reporter with no merged PRs may still be a long-time user.
  const firstTime =
    it.kind === 'pr' &&
    (it.author_prior_merged === 0 || it.author_association === 'FIRST_TIME_CONTRIBUTOR' || it.author_association === 'FIRST_TIMER');
  if (firstTime)
    chips.push(
      <span key="first" className="chip chip-info">
        <User {...I} />
        first-time contributor
      </span>,
    );
  const opened = days(it.created_at);
  const quiet = days(it.updated_at);
  // Who and when, as quiet text rather than more chips.
  chips.push(
    <span
      key="by"
      className="byline"
      title={`opened ${new Date(it.created_at).toISOString().slice(0, 10)}, last activity ${new Date(it.updated_at).toISOString().slice(0, 10)}`}
    >
      @{it.author}
      {!firstTime && it.author_prior_merged !== null && ` · ${it.author_prior_merged} merged`}
      {it.author_account_age_days !== null && it.author_account_age_days < 30 && ' · new account'}
      {` · opened ${ago(opened)}`}
      {quiet >= 7 && quiet < opened && ` · quiet ${quiet} d`}
    </span>,
  );
  return <div className="chips">{chips}</div>;
}

function Item({ it, night, linked }: { it: DashItem; night: string; linked: boolean }) {
  const own = it.repo === OWN_REPO;
  const approved = it.decision === 'approve' || it.decision === 'edit';
  const path = it.kind === 'pr' ? 'pull' : 'issues';
  const shown = approved && it.decided_text ? it.decided_text : it.draft_reply;
  const { rule, model } = splitReason(it.reason);
  const evidence = (it.evidence ?? []).filter((e) => !/^(title|body)\s*[:=]/i.test(e));
  const badge = BADGE[it.bucket] ?? { label: it.bucket, tone: 'gray' };
  const Kind = it.kind === 'pr' ? GitPullRequest : CircleDot;
  const dup = citedDuplicate(it);
  const step = nextStep(it, dup);
  return (
    <li className="row" aria-labelledby={`t-${it.triage_id}`}>
      <div className="row-head">
        <Kind {...I} className="row-kind" aria-label={it.kind === 'pr' ? 'Pull request' : 'Issue'} />
        <h3 id={`t-${it.triage_id}`}>{it.title}</h3>
        <span className={`badge badge-${badge.tone}`}>{badge.label}</span>
      </div>
      <p className={`next-step next-${step.tone}`}>
        <step.Icon {...I} />
        <span>
          {step.verb}
          {step.tone === 'act' && it.draft_reply && !it.posted_url && <span className="dim"> · draft ready</span>}
        </span>
      </p>
      <Chips it={it} path={path} dup={dup} rule={rule} />

      {it.draft_reply && shown && (
        <div className="panel">
          <div className="panel-head">
            <span>{approved ? (it.decision === 'edit' ? 'Your edited reply' : 'Approved reply') : 'Drafted reply'}</span>
            {it.posted_url && (
              <a href={it.posted_url} target="_blank" rel="noreferrer">
                View on GitHub
              </a>
            )}
          </div>
          <div className="panel-body">{shown}</div>
          {!it.posted_url && (
            <div className="panel-foot">
              <form action={approveAction}>
                <Hidden it={it} night={night} />
                <input type="hidden" name="hash" value={hash(it.draft_reply)} />
                <button className="btn btn-sm" disabled={approved}>
                  {approved ? 'Approved' : 'Approve'}
                </button>
              </form>
              <form action={skipAction}>
                <Hidden it={it} night={night} />
                <button className="btn btn-sm">{it.decision === 'skip' ? 'Skipped' : 'Skip'}</button>
              </form>
              <details className="edit">
                <summary className="btn btn-sm">Edit</summary>
                <form action={editAction}>
                  <Hidden it={it} night={night} />
                  <label className="dim" htmlFor={`e-${it.triage_id}`}>
                    Your version of the reply
                  </label>
                  <textarea id={`e-${it.triage_id}`} name="text" defaultValue={shown} />
                  <button className="btn btn-sm">Save and approve</button>
                </form>
              </details>
              <span className="spacer" />
              {own ? (
                <form action={postAction}>
                  <Hidden it={it} night={night} />
                  <button
                    className="btn btn-sm primary"
                    disabled={!approved || it.state !== 'open'}
                    title={!approved ? 'Approve first' : linked ? 'Post as a comment' : 'GitHub asks for permission once, then you press Post again'}
                  >
                    {linked ? 'Post to GitHub' : 'Connect GitHub to post'}
                  </button>
                </form>
              ) : (
                <span className="dim small">Read-only repo · never posted</span>
              )}
            </div>
          )}
        </div>
      )}

      <LabelBar it={it} night={night} />

      <div className="row-foot">
        <span>
          {it.model_path}
          {it.confidence !== null ? ` · ${Math.round(it.confidence * 100)}% confidence` : ''}
          {it.parse_ok ? '' : ' · parse failure'}
        </span>
        <details className="more">
          <summary>
            <ChevronRight {...I} className="chev" />
            Model&apos;s reasoning
          </summary>
          {rule && (
            <p className="more-rule">
              <TriangleAlert {...I} /> {rule}
            </p>
          )}
          <p className="more-reason">
            {rule && <span className="dim">The model said: </span>}
            {model}
          </p>
            {evidence.length > 0 && (
              <>
                <p className="more-title">Model&apos;s evidence</p>
                <ul>
                  {evidence.map((e, i) => (
                    <li key={i}>{e}</li>
                  ))}
                </ul>
              </>
            )}
            {it.duplicates?.length > 0 && (
              <>
                <p className="more-title">Duplicate candidates</p>
                <ul>
                  {it.duplicates.map((d) => (
                    <li key={d.number}>
                      <a href={`https://github.com/${it.repo}/${path}/${d.number}`} target="_blank" rel="noreferrer">
                        #{d.number}
                      </a>{' '}
                      {d.title} <span className="dim">({d.why})</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </details>
      </div>
    </li>
  );
}

/** Was the model right? One tap agrees; "Wrong" picks the right bucket. Writes labels_human for this night. */
function LabelBar({ it, night }: { it: DashItem; night: string }) {
  const agreed = it.label_bucket === it.bucket;
  const corrected = it.label_bucket !== null && !agreed;
  const others = Object.keys(BADGE).filter((b) => b !== it.bucket);
  const customReason = it.label_reason && !['agree', 'corrected'].includes(it.label_reason) ? it.label_reason : null;
  return (
    <div className={`label-bar ${agreed ? 'is-right' : corrected ? 'is-wrong' : ''}`}>
      <span className="label-state">
        {agreed ? (
          <>
            <Check {...I} /> You agreed
          </>
        ) : corrected ? (
          <>
            <CircleX {...I} /> You said <strong>{BADGE[it.label_bucket!]?.label ?? it.label_bucket}</strong>
          </>
        ) : (
          'Was the model right?'
        )}
        {customReason && <span className="dim"> · {customReason}</span>}
      </span>
      {!agreed && (
        <form action={labelAction}>
          <Hidden it={it} night={night} />
          <input type="hidden" name="verdict" value="right" />
          <button className="btn btn-sm" aria-label={`Right: ${BADGE[it.bucket]?.label ?? it.bucket}`}>
            <Check {...I} /> Right
          </button>
        </form>
      )}
      <details className="relabel">
        <summary className={`btn btn-sm${agreed || corrected ? ' quiet' : ''}`}>{agreed || corrected ? 'Change' : 'Wrong'}</summary>
        <form action={labelAction}>
          <Hidden it={it} night={night} />
          <input type="hidden" name="verdict" value="wrong" />
          <select name="bucket" required defaultValue={corrected ? it.label_bucket! : ''} aria-label="The right bucket">
            <option value="" disabled>
              The right bucket…
            </option>
            {others.map((b) => (
              <option key={b} value={b}>
                {BADGE[b]!.label}
              </option>
            ))}
          </select>
          <input type="text" name="reason" maxLength={200} placeholder="Why, in one line (optional)" aria-label="Reason" />
          <button className="btn btn-sm primary">Save</button>
        </form>
      </details>
    </div>
  );
}

function Denied({ user }: { user: { sub?: string; nickname?: string; name?: string; email?: string } }) {
  return (
    <>
      <Topbar loggedIn allowed={false} current="review" />
      <main className="center-page">
        <div className="card">
          <h1>Not on the maintainer list</h1>
          <p>This account cannot see drafts or approve anything.</p>
          <p className="fine">
            Logged in as <code>{user.nickname ?? user.name ?? 'unknown'}</code> · user id <code>{user.sub}</code> · email{' '}
            <code>{user.email ?? 'none (GitHub did not share it)'}</code>
          </p>
          <p className="fine">To allow this account, add the user id to ALLOWED_USERS (or a verified email to ALLOWED_EMAILS) and restart.</p>
        </div>
      </main>
    </>
  );
}
