// Client for Matter's public API. Shapes follow https://docs.getmatter.com/api and
// the official CLI (https://github.com/getmatterapp/matter-cli, src/api.ts).

export type Status = "inbox" | "queue" | "archive";

export interface Page<T> {
  results: T[];
  has_more: boolean;
  next_cursor: string | null;
}

export interface Tag {
  id: string;
  name: string;
  item_count?: number;
}

export interface Item {
  id: string;
  title: string;
  url: string;
  site_name: string | null;
  author: { id: string; name: string } | null;
  content_type: string;
  status: Status | null;
  processing_status: "processing" | "completed" | "failed";
  is_favorite: boolean;
  reading_progress: number;
  word_count: number | null;
  excerpt: string | null;
  markdown?: string | null;
  tags: Tag[];
  updated_at: string;
}

export interface Annotation {
  id: string;
  item_id: string;
  text: string;
  note: string | null;
  created_at: string;
}

export interface ReadingSession {
  date: string;
  seconds_read: number;
}

export interface Account {
  id: string;
  name: string;
  email: string;
  rate_limit: Record<string, number>;
}

export class MatterError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

type Params = Record<string, string | number | boolean | undefined>;

export class Matter {
  constructor(private token: string, private base: string) {}

  async request<T>(method: string, path: string, opts: { params?: Params; body?: unknown } = {}): Promise<T> {
    const url = new URL(this.base + path);
    for (const [key, value] of Object.entries(opts.params ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        "User-Agent": "matter-connector/0.1.0",
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new MatterError(res.status, await errorMessage(res));
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  account() {
    return this.request<Account>("GET", "/me");
  }
}

async function errorMessage(res: Response): Promise<string> {
  if (res.status === 401) {
    return "Matter rejected the API token. Disconnect and reconnect the Matter connector with a new token.";
  }
  if (res.status === 429) {
    const wait = res.headers.get("Retry-After");
    return `Matter's rate limit was reached. Retry ${wait ? `after: ${wait} (seconds or date)` : "in a minute"}.`;
  }
  const body = (await res.json().catch(() => null)) as { error?: { message?: string; field?: string } } | null;
  const field = body?.error?.field ? ` (field: ${body.error.field})` : "";
  return `Matter API error ${res.status}: ${body?.error?.message ?? "no details given"}${field}`;
}
