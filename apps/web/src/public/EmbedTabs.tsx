import { useEffect, useRef, useState } from "react";
import { CopyIcon } from "../ui/icons";
import { Button, CodeBlock, Tabs } from "../ui/primitives";
import { type EmbedTargets, htmlSnippet, imageUrlSnippet, markdownSnippet } from "./snippets";

/** A code block with its own Copy button and a polite status line. */
export function CopySnippet({ code, label }: { code: string; label: string }) {
  const [message, setMessage] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setMessage("Copied.");
    } catch {
      setMessage("Could not copy. Select the text and copy it yourself.");
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setMessage(""), 4000);
  }
  return (
    <div className="public-snippet">
      <CodeBlock code={code} label={label} />
      <div className="public-snippet-actions">
        <Button variant="secondary" icon={<CopyIcon />} onClick={() => void copy()} aria-label={`Copy ${label}`}>
          Copy
        </Button>
        <p className="copy-status" role="status" aria-live="polite">
          {message}
        </p>
      </div>
    </div>
  );
}

/** README markdown, HTML and the bare image URL for one published card, as keyboard-operable tabs. */
export function EmbedTabs({ targets, label = "Embed code" }: { targets: EmbedTargets; label?: string }) {
  return (
    <Tabs
      label={label}
      tabs={[
        { value: "markdown", label: "README markdown", content: <CopySnippet code={markdownSnippet(targets)} label="README markdown" /> },
        { value: "html", label: "HTML", content: <CopySnippet code={htmlSnippet(targets)} label="HTML" /> },
        { value: "image", label: "Image URL", content: <CopySnippet code={imageUrlSnippet(targets)} label="Image URL" /> },
      ]}
    />
  );
}
