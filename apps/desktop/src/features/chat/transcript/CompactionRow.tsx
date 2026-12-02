import { useTranslation } from "react-i18next";
import { formatCompactTokenCount, type ContextCompactionMark } from "@pi-desktop/shared";
import { Markdown } from "../../../components/Markdown";

/** One auditable transcript checkpoint, with an accessible disclosure for its full summary. */
export function CompactionRow({ mark }: { mark: ContextCompactionMark & { summary?: string } }) {
  const { t } = useTranslation();
  const label = t("chat.compactionRow", { times: mark.generation });
  const summary = mark.summarized && !mark.fallback && mark.summary?.trim()
    ? mark.summary
    : undefined;
  const detail = mark.fallback
    ? t("chat.compactionRowSummaryFailed")
    : mark.summarized
      ? t("chat.compactionRowSummary", {
          tokens: formatCompactTokenCount(mark.summaryTokens),
        })
      : t("chat.compactionRowNoSummary");

  return (
    <div
      className="transcript-compaction-row"
      role={summary ? "group" : "separator"}
      aria-label={summary ? label : undefined}
      data-testid="transcript-compaction-row"
    >
      <span className="transcript-compaction-label">{label}</span>
      {summary ? (
        <details className="transcript-compaction-disclosure">
          <summary className="transcript-compaction-detail">{detail}</summary>
          <div
            className="transcript-compaction-summary prose-chat"
            role="region"
            aria-label={label}
            tabIndex={0}
            data-testid="transcript-compaction-summary"
          >
            <Markdown source={summary} renderDiagrams={false} />
          </div>
        </details>
      ) : (
        <span className="transcript-compaction-detail">{detail}</span>
      )}
    </div>
  );
}
