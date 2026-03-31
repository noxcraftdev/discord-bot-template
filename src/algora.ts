import type { Bounty } from "./types.js";

// The @algora/sdk requires an org param but the underlying tRPC endpoint supports
// a global query. We call it directly to scan all active bounties at once.
const ALGORA_API = "https://console.algora.io/api/trpc";

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;

interface AlgoraBountyItem {
  id: string;
  status: string;
  kind: string;
  task: {
    title: string;
    body: string;
    url: string;
    repo_name: string;
    repo_owner: string;
    number: number;
    tech: string[];
  };
  org: {
    handle: string;
    display_name: string;
  };
  tech: string[];
  reward: { amount: number; currency: string } | null;
  reward_formatted: string | null;
  created_at: string;
}

interface AlgoraResponse {
  result: {
    data: {
      json: {
        items: AlgoraBountyItem[];
        next_cursor: string | null;
      };
    };
  };
}

async function fetchPage(
  cursor: string | null,
  limit: number
): Promise<{ items: AlgoraBountyItem[]; next_cursor: string | null }> {
  const input: Record<string, unknown> = { limit, status: "open" };
  if (cursor) input.cursor = cursor;

  const url = new URL(`${ALGORA_API}/bounty.list`);
  url.searchParams.set("batch", "1");
  url.searchParams.set("input", JSON.stringify({ "0": { json: input } }));

  const res = await fetch(url.toString(), {
    headers: {
      Accept: "application/json",
      "User-Agent": "bounty-hunter/1.0",
    },
  });

  if (!res.ok) {
    throw new Error(`Algora API error: ${res.status} ${res.statusText}`);
  }

  const json = (await res.json()) as AlgoraResponse[];
  return json[0].result.data.json;
}

// Parse GitHub owner, repo, and issue number from a GitHub issue URL.
// Returns null if the URL is not a recognizable GitHub issue URL.
function parseGithubIssueUrl(
  url: string | null | undefined
): { owner: string; repo: string; number: number } | null {
  if (!url) return null;
  const match = url.match(
    /github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/
  );
  if (!match) return null;
  return { owner: match[1], repo: match[2], number: parseInt(match[3], 10) };
}

async function isGithubIssueOpen(
  owner: string,
  repo: string,
  number: number
): Promise<boolean> {
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/issues/${number}`;

  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "bounty-hunter/1.0",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (GITHUB_TOKEN) {
    headers["Authorization"] = `Bearer ${GITHUB_TOKEN}`;
  }

  try {
    const res = await fetch(apiUrl, { headers, signal: AbortSignal.timeout(10_000) });
    if (res.status === 404) return false;
    if (!res.ok) {
      console.warn(`[algora] GitHub API error for ${owner}/${repo}#${number}: ${res.status}`);
      // On API errors (e.g. rate limit), optimistically include the bounty
      return true;
    }
    const json = (await res.json()) as { state: string };
    return json.state === "open";
  } catch (err) {
    console.warn(`[algora] GitHub check failed for ${owner}/${repo}#${number}: ${err}`);
    return true;
  }
}

function detectLanguage(item: AlgoraBountyItem): string | null {
  const techSources = [
    ...(item.tech ?? []),
    ...(item.task.tech ?? []),
  ];

  if (techSources.length > 0) {
    // Return the first non-empty tech tag as a best-effort language label
    return techSources[0] ?? null;
  }
  return null;
}

export async function scanAlgora(minRewardUsd: number): Promise<Bounty[]> {
  const candidates: Array<{ item: AlgoraBountyItem; language: string | null }> = [];
  let cursor: string | null = null;
  let page = 0;
  const maxPages = 20; // safety cap

  console.log("[algora] Scanning all active bounties...");

  while (page < maxPages) {
    let data: { items: AlgoraBountyItem[]; next_cursor: string | null };

    try {
      data = await fetchPage(cursor, 100);
    } catch (err) {
      console.warn(`[algora] Fetch error on page ${page}: ${err}`);
      break;
    }

    if (!data.items.length) break;

    for (const item of data.items) {
      if (item.kind !== "dev") continue;
      if (!item.reward || item.reward.amount < minRewardUsd * 100) continue;
      // Skip bounties with no task URL -- they can't be verified or acted on
      if (!item.task?.url) continue;

      candidates.push({ item, language: detectLanguage(item) });
    }

    if (!data.next_cursor) break;
    cursor = data.next_cursor;
    page++;
  }

  console.log(`[algora] ${candidates.length} candidates >= $${minRewardUsd}. Cross-checking GitHub issue status...`);

  // Check GitHub issue status for each candidate in parallel (batched to avoid hammering the API)
  const BATCH = 10;
  const results: Bounty[] = [];

  for (let i = 0; i < candidates.length; i += BATCH) {
    const batch = candidates.slice(i, i + BATCH);

    const checks = await Promise.all(
      batch.map(async ({ item, language }) => {
        const parsed = parseGithubIssueUrl(item.task.url);

        // If we can't parse the URL it's probably not a GitHub issue; include it
        if (!parsed) return { item, language, open: true };

        const open = await isGithubIssueOpen(parsed.owner, parsed.repo, parsed.number);
        return { item, language, open };
      })
    );

    for (const { item, language, open } of checks) {
      if (!open) {
        console.log(`[algora] Skipping closed issue: ${item.task.url}`);
        continue;
      }

      results.push({
        id: `algora:${item.id}`,
        title: item.task.title,
        repo: `${item.task.repo_owner}/${item.task.repo_name}`,
        issueUrl: item.task.url,
        rewardUsd: item.reward!.amount / 100,
        rewardFormatted: item.reward_formatted ?? `$${item.reward!.amount / 100}`,
        org: item.org.display_name || item.org.handle,
        createdAt: new Date(item.created_at),
        issueBody: item.task.body ?? "",
        language,
        commentCount: 0,
        repoStars: 0,
        source: "algora",
      });
    }
  }

  console.log(`[algora] Found ${results.length} open bounties >= $${minRewardUsd}`);
  return results;
}
