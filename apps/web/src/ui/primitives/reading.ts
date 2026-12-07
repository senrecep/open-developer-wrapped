// Pure wording for <Reading>: what a reading shows and says for each data state. A missing value is never shown as 0.

export type ReadingState = "value" | "zero" | "partial" | "unavailable" | "not_collected";

export const READING_STATE_WORDS: Readonly<Record<"unavailable" | "not_collected", string>> = Object.freeze({
  unavailable: "Unavailable",
  not_collected: "Not collected",
});

/** The visible value text: the formatted value for value/zero/partial, a word otherwise. */
export function readingDisplay(state: ReadingState, value: string): { text: string; atLeast: boolean } {
  if (state === "unavailable" || state === "not_collected") return { text: READING_STATE_WORDS[state], atLeast: false };
  return { text: value, atLeast: state === "partial" };
}

/** Screen-reader note that goes with the ">=" mark of a partial reading. */
export const PARTIAL_SR_TEXT = "at least; some sources were not fully collected";
