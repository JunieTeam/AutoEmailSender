import { useNavigate, useSearch } from "@tanstack/react-router";
import { LibraryTab } from "@/pages/library";
import { PageTitle } from "@/components/page-title";
import { Segments } from "@/components/ui/segments";
import { Tabs } from "@/components/tabs";
import { Candidates } from "@/pages/candidates";
import { Crawls } from "@/pages/crawls";
import { TABS } from "@/pages/find-search";

const TAB_NAMES: Record<(typeof TABS)[number], string> = { candidates: "候选", crawl: "智能整理", library: "导师库" };

export function FindPage() {
  const search = useSearch({ from: "/find" });
  const navigate = useNavigate({ from: "/find" });
  return (
    <>
      <header className="shrink-0 px-7 pt-5 phone:px-4 phone:pt-3">
        <PageTitle up={() => void navigate({ to: "/more", replace: true })}>找导师</PageTitle>
        <Segments
          label="找导师"
          className="my-4"
          value={search.tab}
          options={TABS.map((tab) => [tab, TAB_NAMES[tab]] as const)}
          onChange={(tab) => void navigate({ search: (s) => ({ ...s, tab }), replace: true })}
        />
      </header>
      <Tabs shown={search.tab}>
        {(tab) => (tab === "crawl" ? <Crawls /> : tab === "library" ? <LibraryTab /> : <Candidates />)}
      </Tabs>
    </>
  );
}
