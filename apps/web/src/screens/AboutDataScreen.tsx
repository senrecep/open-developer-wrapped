import { useEffect, type ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { ABOUT_ANCHORS, resolveAboutAnchor, type AboutSectionId } from "../about/anchors";
import type { Me } from "../api-client";
import { SessionGate } from "../components/AppShell";
import { PageHeader } from "../components/shell";

export function AboutDataScreen() {
  return <SessionGate>{(me) => <AboutData me={me} />}</SessionGate>;
}

/** Anchors the dashboard links to (`/about-data#<id>`); kept stable because tiles and sections point at them. */
export const ABOUT_SECTIONS: ReadonlyArray<{ id: AboutSectionId; title: string; body: ReactNode }> = [
  {
    id: "commits",
    title: "Commits",
    body: (
      <>
        <p>
          A commit counts when its author email or name matches one of your confirmed aliases and its author date falls in the selected period, in your
          timezone. Each commit counts once, even when it appears in several repositories (forks, mirrors, renamed copies): commits are matched by their id.
        </p>
        <p>
          Merge commits, commits by bots and commits no longer reachable from any branch (after a force-push or a deleted branch) are not counted.
          Co-authored commits are not added to the total. They are counted separately, from Co-authored-by trailers that match your confirmed
          identities, and partial coverage is shown.
        </p>
      </>
    ),
  },
  {
    id: "active-days",
    title: "Active days",
    body: <p>A day is active when at least one of your commits, pull requests or reviews happened on it, by the calendar of your timezone.</p>,
  },
  {
    id: "streaks",
    title: "Streaks",
    body: (
      <p>
        The longest streak is the longest run of consecutive active days in the period. A streak that touches the start of the synced history may be longer
        than shown, because days before the first synced day are unknown; such streaks are marked &quot;may be longer&quot;.
      </p>
    ),
  },
  {
    id: "current-streak",
    title: "Current streak",
    body: (
      <p>
        The current streak counts consecutive active days ending today or yesterday, so a day without activity yet does not end it. When the last
        successful sync is more than a day old, the streak is shown as of that sync. It needs confirmed emails, because commits from an unconfirmed
        address would leave gaps.
      </p>
    ),
  },
  {
    id: "repos",
    title: "Active repositories",
    body: (
      <p>
        A repository is active when it holds at least one of your commits, pull requests or reviews in the period. Grouped copies count as one. When some
        repositories could not be read, the number is a lower bound and is marked partial.
      </p>
    ),
  },
  {
    id: "pull-requests",
    title: "Pull requests",
    body: (
      <>
        <p>
          Opened counts pull requests you created in the period. Merged counts those merged in the period; a merged pull request without a known merge date is
          listed separately. Lifetime is measured from opening to merge or close, as a median and as the time the slowest tenth exceeds.
        </p>
        <p>Drafts are counted apart from open pull requests.</p>
      </>
    ),
  },
  {
    id: "reviews",
    title: "Reviews",
    body: (
      <p>
        A review counts when you submitted it on someone else&apos;s pull request in the period, by outcome: approved, changes requested or commented. Some
        code hosts or sign-in methods do not expose reviews; the tile then says so instead of showing a number.
      </p>
    ),
  },
  {
    id: "lines",
    title: "Lines changed",
    body: (
      <p>
        Lines added plus lines removed in your commits, as reported by the code host. Reading these takes one request per commit, so it is collected only
        after you opt in. Source code itself is never downloaded or stored.
      </p>
    ),
  },
  {
    id: "languages",
    title: "Languages",
    body: (
      <p>
        Language shares come from each repository's overall language mix, weighted by your activity in it, so they are not a measure of the code you wrote.
        A Bitbucket repository without a language label is estimated from its file extensions and sizes. Repositories without language data show as unknown.
      </p>
    ),
  },
  {
    id: "coverage",
    title: "Coverage",
    body: (
      <p>
        Coverage is the share of known repositories that could be read during the last sync. Repositories that were lost, are forbidden or kept failing
        are listed by name. When coverage is low, numbers that depend on the missing repositories are marked partial rather than shown as exact.
      </p>
    ),
  },
  {
    id: "contributions",
    title: "Contribution calendar",
    body: (
      <p>
        Some code hosts publish their own contribution calendar. When available it can be shown next to the activity calendar built by this server. The two
        differ: the code host applies its own rules (for example about forks, default branches and private work), while the activity calendar follows the
        settings on this server.
      </p>
    ),
  },
  {
    id: "identity",
    title: "Identity",
    body: (
      <p>
        Commits carry an author email and name, not an account. This server suggests aliases from your connected accounts and from commit authors it has
        seen; only the ones you confirm are used. After every change the attribution is recomputed at once, and the statistics follow with the next background
        job. <Link className="tap" to="/identity">Review your aliases</Link>
      </p>
    ),
  },
  {
    id: "scope",
    title: "Branch scope",
    body: (
      <p>
        Default branch only counts commits reachable from each repository&apos;s default branch. All branches also counts work on branches that were never
        merged; squash or rebase merges then count twice while their branch exists. The default setting applies to every repository unless you override it
        per repository.{" "}
        <Link className="tap" to="/repos">Repository settings</Link>
      </p>
    ),
  },
  {
    id: "exclusions",
    title: "Exclusions",
    body: (
      <p>
        An excluded repository contributes nothing to your numbers. By default every commit seen in it is also left out where the same commit appears in
        another copy (matched by commit id); you can choose to leave out only the excluded copy instead. Data already synced is kept, so including the
        repository again needs no new sync.
      </p>
    ),
  },
  {
    id: "timezone",
    title: "Timezone",
    body: (
      <p>
        Days, weeks and years are cut in the timezone chosen during setup, so a commit late in the evening lands on the day you made it. The weekday and hour
        chart uses the same timezone.
      </p>
    ),
  },
  {
    id: "date-kind",
    title: "Commit dates of unknown kind",
    body: (
      <>
        <p>
          A commit has two dates: when it was written (author date) and when it was last applied, for example by a rebase (committer date). Counts use the
          author date when the code host provides it, otherwise the committer date.
        </p>
        <p>
          Some code hosts report a single date per commit without saying which of the two it is. Those commits still count, on the day of that date, but
          their day or hour can be off when the commit was rebased or applied later. The dashboard says how many commits this affects, and the weekday and
          hour chart and the activity calendar carry the same note. Connections lists which date each code host reports.
        </p>
      </>
    ),
  },
];

/** Scrolls the section a fragment points at into view and moves focus to its heading. */
function focusSection(hash: string) {
  const id = resolveAboutAnchor(hash);
  if (!id) return;
  const heading = document.getElementById(`${id}-title`);
  if (!heading) return;
  heading.scrollIntoView({ block: "start" });
  heading.focus({ preventScroll: true });
}

const aliasesOf = (id: AboutSectionId): readonly string[] => ABOUT_ANCHORS.find((a) => a.id === id)?.aliases ?? [];

function AboutData({ me }: { me: Me }) {
  const { hash } = useLocation();

  // React Router does not scroll to fragments: bring the linked section into view and move focus to its heading.
  // Older anchors derived from KPI ids (for example #reviews-given) resolve to their section.
  useEffect(() => focusSection(hash), [hash]);
  // A fragment typed into the address bar (or a same-page link outside the router) changes only window.location.
  useEffect(() => {
    const onHashChange = () => focusSection(window.location.hash);
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  return (
    <div className="stack">
      <PageHeader title="About the data" />
      <p className="muted">
        How each number on the dashboard is counted, and why some are partial or not available. Everything is computed on this server from read-only data;
        source code is never collected.
      </p>
      <nav aria-label="On this page">
        <ul className="toc">
          {ABOUT_SECTIONS.map((s) => (
            <li key={s.id}><Link className="tap" to={`#${s.id}`}>{s.title}</Link></li>
          ))}
        </ul>
      </nav>
      <div className="prose stack">
        {ABOUT_SECTIONS.map((s) => (
          <section key={s.id} id={s.id} aria-labelledby={`${s.id}-title`}>
            {aliasesOf(s.id).map((alias) => <span key={alias} id={alias} />)}
            <h2 id={`${s.id}-title`} tabIndex={-1}>{s.title}</h2>
            {s.body}
          </section>
        ))}
      </div>
    </div>
  );
}
