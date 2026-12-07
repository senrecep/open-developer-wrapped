import type { Key, ReactNode } from "react";
import type { DataAttributes } from "./controls";

export interface RuledColumn<Row> {
  key: string & keyof Row;
  header: ReactNode;
  align?: "left" | "right" | "center";
  numeric?: boolean;
}

/** A ruled data table: heavier rule under the head, hairlines between rows, numeric columns right-aligned in mono. */
export function RuledTable<Row extends Record<string, ReactNode>>({
  caption,
  columns,
  rows,
  rowKey,
  rowAttrs,
  captionVisible = false,
}: {
  caption: string;
  columns: readonly RuledColumn<Row>[];
  rows: readonly Row[];
  rowKey: (row: Row, index: number) => Key;
  /** Optional `data-*` attributes for each body row. */
  rowAttrs?: (row: Row, index: number) => DataAttributes;
  captionVisible?: boolean;
}) {
  const cls = (c: RuledColumn<Row>) => {
    const align = c.align ?? (c.numeric ? "right" : "left");
    return [c.numeric ? "num" : "", `align-${align}`].filter(Boolean).join(" ");
  };
  return (
    <div className="table-wrap">
      <table className="ruled">
        <caption className={captionVisible ? "ruled-caption" : "sr-only"}>{caption}</caption>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} scope="col" className={cls(c)}>{c.header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={rowKey(row, i)} {...rowAttrs?.(row, i)}>
              {columns.map((c, ci) =>
                ci === 0 ? (
                  <th key={c.key} scope="row" className={cls(c)}>{row[c.key]}</th>
                ) : (
                  <td key={c.key} className={cls(c)}>{row[c.key]}</td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
