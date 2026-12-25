// Tool: read_candidate. Returns the number, title and body of one item, and nothing else from GitHub's response.
import type { GitHub } from '../github/client.ts';
import type { CandidateText } from './compare.ts';

export type ReadCandidateFn = (repo: string, number: number, signal?: AbortSignal) => Promise<CandidateText>;

/** Pass the read-only client (createReadClient): it refuses anything but GET. */
export function githubCandidateReader(gh: GitHub): ReadCandidateFn {
  return async (repo, number, signal) => {
    const [owner, name] = repo.split('/') as [string, string];
    const { data } = await gh.issues.get({ owner, repo: name, issue_number: number, request: { signal } });
    return { number: data.number, title: data.title, body: data.body ?? '' };
  };
}
