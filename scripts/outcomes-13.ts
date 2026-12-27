// What the maintainers did with the 13 items night 7 called DUPLICATE. Read-only: GET requests to GitHub.
// Timestamps, states and duplicate events come from the API on every run; only CLAIMS (what the agent cited, from
// the night-7 digest/eval) and NOTES (a reading of the closing threads, with links) are written by hand.
// Reads through the `gh` CLI (GET only), so it needs `gh auth login` and no token in .env.
// Usage: npx tsx scripts/outcomes-13.ts
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const NIGHT7_START = '2026-10-23T20:30:00Z';
const M = 'mastra-ai/mastra';
const T = 'temporalio/temporal';

interface Entry {
  repo: string;
  number: number;
  cited: number[];
  citedNote?: string;
  closingLink: string | null;
  note: string;
}

const gh = (repo: string, path: string) => `https://github.com/${repo}/${path}`;

const ENTRIES: Entry[] = [
  { repo: M, number: 26285, cited: [26282], closingLink: null, note: 'Merged. The cited sibling PR #26282 (Word toolset) was merged separately.' },
  { repo: M, number: 26287, cited: [26281, 26282, 26283], closingLink: null, note: 'Merged. Sibling toolset PRs, each its own work.' },
  { repo: M, number: 27904, cited: [24915], closingLink: null, note: 'Merged. Body says "Fixes #27805" (also in this list) and "Supersedes #28174".' },
  { repo: M, number: 28015, cited: [28014], closingLink: null, note: 'Merged BEFORE night 7 started, so the agent triaged an item that was already merged. Its draft also said #28014 "was recently merged"; #28014 was still open and merged on 2026-10-29.' },
  { repo: T, number: 12589, cited: [], citedNote: 'The digest truncates the draft at "#11…"; the full citation was only in the October database, which is gone.', closingLink: null, note: 'Merged. One of a series of log-tagging PRs.' },
  { repo: T, number: 12590, cited: [12578], closingLink: null, note: 'Merged. Same series.' },
  { repo: T, number: 12591, cited: [12578, 12589, 11783], closingLink: null, note: 'Merged. Same series; the cited #12589 was merged too.' },
  { repo: M, number: 27245, cited: [26684], closingLink: gh(M, 'pull/32736'), note: 'Closed as completed; the closing comment credits #32736 and #33801.' },
  { repo: M, number: 27364, cited: [24878], closingLink: gh(M, 'pull/29794'), note: 'Closed as completed 2 seconds after #29794 was merged. A maintainer had re-checked it and narrowed it to shutdown.' },
  { repo: M, number: 27805, cited: [25414], closingLink: gh(M, 'pull/27904'), note: 'Closed as completed 1 second after #27904 was merged, which says "Fixes #27805". The agent called both of them duplicates of other items.' },
  { repo: M, number: 27926, cited: [25978], closingLink: gh(M, 'pull/28080'), note: 'Closed as completed 2 seconds after #28080 was merged, 48 minutes AFTER night 7 started.' },
  {
    repo: M, number: 27860, cited: [25852],
    closingLink: gh(M, 'issues/27860#issuecomment-6745875277'),
    note: 'Not closed as a duplicate, stale or declined outright: a maintainer reproduced it, found the gap narrower than reported, and closed it "in favour of #29766", a new issue opened 2 seconds earlier ("Supersedes #27860"). #29766 did not exist on night 7 and is not the cited #25852, which is a different bug (dropped toolsets).',
  },
  {
    repo: M, number: 28089, cited: [27734, 26844],
    closingLink: gh(M, 'pull/28089#issuecomment-7323449049'),
    note: 'Superseded by #28948 (opened 2026-10-30, includes its commits), then closed by the repo bot under a 7-day inactivity rule. #28948 was closed by the same rule a minute later, so neither was merged. #28948 is not one of the cited PRs, so the agent was not partly right. Of the cited PRs, #27734 was merged (another bug) and #26844 was closed because #27389 had fixed its issue (#26474; #28089 fixes #27999).',
  },
];

const run = promisify(execFile);
async function get<X>(path: string, paginate = false): Promise<X> {
  const args = ['api', '--method', 'GET', path, ...(paginate ? ['--paginate', '--slurp'] : [])];
  const { stdout } = await run('gh', args, { maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(stdout) as X;
}
interface Issue {
  html_url: string;
  title: string;
  created_at: string;
  state: string;
  state_reason: string | null;
  closed_at: string | null;
  closed_by: { login: string } | null;
  pull_request?: { merged_at: string | null };
}

const items = await Promise.all(
  ENTRIES.map(async (e) => {
    const base = `repos/${e.repo}/issues/${e.number}`;
    const i = await get<Issue>(base);
    const timeline = (await get<{ event?: string }[][]>(`${base}/timeline?per_page=100`, true)).flat();
    const mergedAt = i.pull_request?.merged_at ?? null;
    return {
      item: `${e.repo}#${e.number}`,
      url: i.html_url,
      kind: i.pull_request ? 'pr' : 'issue',
      title: i.title,
      created_at: i.created_at,
      state: i.state,
      state_reason: i.state_reason ?? null,
      merged: mergedAt !== null,
      merged_at: mergedAt,
      closed_at: i.closed_at,
      closed_by: i.closed_by?.login ?? null,
      closed_before_night7_started: i.closed_at !== null && Date.parse(i.closed_at) < Date.parse(NIGHT7_START),
      marked_as_duplicate_events: timeline.filter((t) => t.event === 'marked_as_duplicate').length,
      agent_cited: e.cited,
      ...(e.citedNote ? { agent_cited_note: e.citedNote } : {}),
      closing_link: e.closingLink ?? i.html_url,
      note: e.note,
    };
  }),
);

const count = (f: (i: (typeof items)[number]) => boolean) => items.filter(f).length;
const out = {
  generated_by: 'scripts/outcomes-13.ts',
  fetched_at: new Date().toISOString(),
  night7_started_at: NIGHT7_START,
  sources: 'GitHub REST API (issue + timeline). agent_cited: docs/digests/2026-10-24-night7.md and docs/eval/2026-10-25-live-nights7.md. note: read by hand from the threads.',
  summary: {
    pr_merged: count((i) => i.merged),
    issue_closed_completed: count((i) => i.kind === 'issue' && i.state_reason === 'completed'),
    issue_closed_not_planned: count((i) => i.kind === 'issue' && i.state_reason === 'not_planned'),
    pr_closed_unmerged: count((i) => i.kind === 'pr' && i.state === 'closed' && !i.merged),
    marked_as_duplicate_on_github: count((i) => i.marked_as_duplicate_events > 0),
    closed_before_night7_started: count((i) => i.closed_before_night7_started),
  },
  items,
};
await writeFile(resolve('docs/eval/outcomes-13.json'), `${JSON.stringify(out, null, 2)}\n`);
console.log(out.summary);
