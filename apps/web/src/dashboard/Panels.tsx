import type { DashboardViewModel, HeatmapModel, MonthlyModel, RecordsModel, Section } from "@odw/reports";
import { useState } from "react";
import { Link } from "react-router";
import { Heatmap, HeatLegend } from "../components/charts/Heatmap";
import { MonthlyChart } from "../components/charts/MonthlyChart";
import { Footnote, FootnoteList, FootnoteRef, InstrumentPanel, PartialMark, RecordStamp, Tabs } from "../ui/primitives";
import { dateRange, longDate, monthLong, periodDays, shortDate } from "./dates";
import { formatCount } from "./format";
import { withRecordMonth } from "./records";
import { readyData, SectionView } from "./SectionView";
import { useWidth } from "./useWidth";

const plural = (n: number, one: string, many: string) => `${formatCount(n)} ${n === 1 ? one : many}`;

/** A record stamp that settles once on first paint (opacity and scale, static under reduced motion). */
export function SettlingStamp({ children }: { children: string }) {
  return (
    <span className="stamp-settle" data-record="">
      <RecordStamp>{children}</RecordStamp>
    </span>
  );
}

/** Older fixtures and servers may send the monthly section as a bare point list; read both. */
function monthlyOf(section: Section<MonthlyModel> | undefined): Section<MonthlyModel> {
  if (!section) return { state: "empty", message: "" };
  if (section.state !== "ready") return section;
  const data = section.data as MonthlyModel | Array<{ key: string; label: string; value: number }>;
  if (!Array.isArray(data)) return section;
  const points = data.map((p) => ({ month: p.key, label: p.label, value: p.value, elapsed: true, record: false }));
  const total = points.reduce((a, p) => a + p.value, 0);
  const best = points.reduce((b, p, i) => (p.value > (points[b]?.value ?? 0) ? i : b), 0);
  if (total > 0 && points[best]) points[best].record = true;
  return { state: "ready", data: { points, total, normal: points.length ? total / points.length : 0, normalLabel: "mean of observed months", elapsedMonths: points.length } };
}

/** The record month comes from the Records panel, so the chart's stamp and "Busiest month" always agree. */
function withRecords(section: Section<MonthlyModel>, records: RecordsModel | null): Section<MonthlyModel> {
  return section.state === "ready" ? { state: "ready", data: withRecordMonth(section.data, records) } : section;
}

function HeatmapView({ model, records }: { model: HeatmapModel; records: RecordsModel | null }) {
  const [ref, width] = useWidth<HTMLDivElement>(960);
  const isActivity = model.source === "activity";
  const day = isActivity ? records?.busiestDay ?? null : null;
  const streak = isActivity ? records?.longestStreak ?? null : null;
  return (
    <div className="daily">
      <div className="heatmap-container" ref={ref}>
        <Heatmap model={model} width={width} recordDate={day?.date ?? null} streak={streak} />
      </div>
      <div className="daily-foot">
        <HeatLegend />
        {model.caveat && <p className="muted section-caption">{model.caveat}</p>}
      </div>
      {(day || streak) && (
        <p className="stamps">
          {day && <SettlingStamp>{`${shortDate(day.date)} · ${plural(day.count, "commit", "commits")} in one day`}</SettlingStamp>}
          {streak && <SettlingStamp>{`${streak.days}-day streak, ${shortDate(streak.start)} – ${shortDate(streak.end)}`}</SettlingStamp>}
        </p>
      )}
    </div>
  );
}

/** The year's calendar, with Activity and Contributions tabs when the host provides a contribution calendar. */
export function DailyObservations({ model }: { model: DashboardViewModel }) {
  const { activity, contributions } = model.heatmap;
  const records = readyData(model.records);
  const days = periodDays(model.header.period.start, model.header.period.endExclusive);
  const [tab, setTab] = useState("activity");
  const current = tab === "contributions" && contributions ? contributions : activity;
  return (
    <InstrumentPanel
      id="daily"
      title={`Daily observations · ${formatCount(days)} days`}
      meta={
        <>
          {current.calendarLabel}
          <FootnoteRef id="daily-source" n={1} />
        </>
      }
      footnotes={
        <FootnoteList label="Notes on the daily observations">
          <Footnote id="daily-source" n={1}>
            Source: {current.calendarLabel}. Days are counted in your timezone; a stronger cell means more activity that day (see the Less–More scale).
            {contributions && (
              <>
                {" "}
                <Link to="/about-data#contributions">Why the two calendars differ</Link>
              </>
            )}
          </Footnote>
        </FootnoteList>
      }
    >
      {contributions ? (
        <Tabs
          label="Calendar source"
          value={tab}
          onValueChange={setTab}
          tabs={[
            { value: "activity", label: activity.calendarLabel, content: <HeatmapView model={activity} records={records} /> },
            // The records are counted from commits, so they are marked on the activity calendar only.
            { value: "contributions", label: contributions.calendarLabel, content: <HeatmapView model={contributions} records={null} /> },
          ]}
        />
      ) : (
        <HeatmapView model={activity} records={records} />
      )}
    </InstrumentPanel>
  );
}

/** Commits per month against the mean of the elapsed months, with the record month stamped and a sum line. */
export function MonthlyPanel({ section, records }: { section: DashboardViewModel["monthly"]; records?: DashboardViewModel["records"] | undefined }) {
  const monthly = withRecords(monthlyOf(section), records ? readyData(records) : null);
  const [ref, width] = useWidth<HTMLDivElement>(640);
  const data = readyData(monthly);
  return (
    <InstrumentPanel
      id="monthly"
      title="Monthly commits vs. normal"
      meta={data ? `normal = ${formatCount(Math.round(data.normal))}/mo` : null}
    >
      <div className="monthly-container" ref={ref}>
        <SectionView section={monthly}>
          {(m) => {
            const record = m.points.find((p) => p.record);
            const first = m.points[0];
            const last = m.points[m.points.length - 1];
            return (
              <>
                <MonthlyChart title="Commits by month" points={m.points} normal={m.normal} width={width} valueLabel="Commits" />
                <p className="sum-line num" data-sum-line="monthly">
                  {first && last ? `${first.label}–${last.label}` : "Year"} sum = {formatCount(m.total)} commits
                </p>
                <p className="muted section-caption">
                  Normal is the {m.normalLabel} ({plural(m.elapsedMonths, "month", "months")}).
                  {m.points.some((p) => !p.elapsed) && " Hatched months have not happened yet."}
                </p>
                {record && (
                  <p className="stamps">
                    <SettlingStamp>{`${monthLong(record.month)} · ${plural(record.value, "commit", "commits")}`}</SettlingStamp>
                  </p>
                )}
              </>
            );
          }}
        </SectionView>
      </div>
    </InstrumentPanel>
  );
}

/**
 * Personal records as a ruled list; each one's dates are in its footnote. While coverage has gaps every count record is
 * a lower bound (they are all counted from commits); the longest streak is one only when it may run on past the
 * collected days (the server's rule, shared with Wrapped): those rows carry the partial mark and say why in their
 * footnote.
 */
export function RecordsPanel({
  section,
  partial = false,
  streakMayBeLonger = false,
}: {
  section: DashboardViewModel["records"] | undefined;
  partial?: boolean;
  streakMayBeLonger?: boolean;
}) {
  if (!section) return null;
  const data = readyData(section);
  const gap = " A lower bound: some repositories were not fully read.";
  const rows: Array<{ id: string; label: string; value: string; note: string; partial: boolean }> = [];
  // Count records are lower bounds under a coverage gap; the longest streak follows the server's streak rule only
  // (kpiIsLowerBound: an uncollected month touching the run), as Wrapped and the share card do.
  const add = (id: string, label: string, value: string, note: string, lower = partial) =>
    rows.push({ id, label, value, note: partial && id !== "longest-streak" ? `${note}${gap}` : note, partial: lower });
  if (data?.busiestDay) add("busiest-day", "Busiest day", plural(data.busiestDay.count, "commit", "commits"), `Busiest day: ${longDate(data.busiestDay.date)}.`);
  if (data?.longestStreak) {
    const note = `Longest streak: ${dateRange(data.longestStreak.start, data.longestStreak.end)}.${streakMayBeLonger ? " It touches days outside the collected data, so it may be longer." : ""}`;
    add("longest-streak", "Longest streak", plural(data.longestStreak.days, "day", "days"), note, streakMayBeLonger);
  }
  if (data?.busiestMonth) add("busiest-month", "Busiest month", plural(data.busiestMonth.count, "commit", "commits"), `Busiest month: ${monthLong(data.busiestMonth.month)}.`);
  if (data?.busiestWeek) add("busiest-week", "Busiest week", plural(data.busiestWeek.count, "commit", "commits"), `Busiest week: the week starting ${longDate(data.busiestWeek.start)}.`);
  if (data?.currentStreak) add("current-streak", "Current streak", plural(data.currentStreak.days, "day", "days"), `Current streak: since ${longDate(data.currentStreak.start)}.`);
  return (
    <InstrumentPanel
      id="records"
      title="Records"
      footnotes={
        rows.length > 0 ? (
          <FootnoteList label="Dates of the records">
            {rows.map((r, i) => (
              <Footnote key={r.id} id={`record-${r.id}`} n={i + 1}>{r.note}</Footnote>
            ))}
          </FootnoteList>
        ) : null
      }
    >
      <SectionView section={section}>
        {() =>
          rows.length === 0 ? (
            <p className="muted empty-section">No records in this period yet.</p>
          ) : (
            <dl className="record-list">
              {rows.map((r, i) => (
                <div key={r.id} className="record-row" data-record-row={r.id} data-state={r.partial ? "partial" : "value"}>
                  <dt>{r.label}</dt>
                  <dd className="num">
                    {r.partial && <PartialMark srText="at least " />}
                    {r.value}
                    <FootnoteRef id={`record-${r.id}`} n={i + 1} />
                  </dd>
                </div>
              ))}
            </dl>
          )
        }
      </SectionView>
    </InstrumentPanel>
  );
}
