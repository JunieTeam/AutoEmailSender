import type { CandidateFilter } from "@/api/types";

export const TABS = ["candidates", "crawl", "library"] as const;

export function findSearch(s: Record<string, unknown>) {
  const filter: CandidateFilter =
    s.filter === "new" || s.filter === "supplement" || s.filter === "maybe" || s.filter === "missing_email"
      ? s.filter
      : "all";
  return {
    tab: TABS.find((tab) => tab === s.tab) ?? "candidates",
    filter,
    crawl: Number(s.crawl) || undefined,
    processed: s.processed === true,
    /** Each tab has its own page, kept while another tab is on show. */
    page: Math.max(1, Number(s.page) || 1),
    recordPage: Math.max(1, Number(s.recordPage) || 1),
    libraryPage: Math.max(1, Number(s.libraryPage) || 1),
    detail: Number(s.detail) || undefined,
    /** The candidate on show beside the list, or over it in a narrow window. */
    candidate: Number(s.candidate) || undefined,
    org: typeof s.org === "string" && s.org !== "" ? s.org : undefined,
    q: typeof s.q === "string" && s.q !== "" ? s.q : undefined,
    /** The candidates' keyword; the library has its own. */
    keyword: typeof s.keyword === "string" && s.keyword !== "" ? s.keyword : undefined,
  };
}
