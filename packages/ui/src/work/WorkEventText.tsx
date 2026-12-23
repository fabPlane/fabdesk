import type { WorkEvent } from "@fabdesk/protocol";
import { useLanguage } from "../i18n/LanguageProvider";

/** Interpolate once so markup stays in React and placeholder-like user text stays literal. */
export function WorkEventText({ event }: { event: WorkEvent }) {
  const { t } = useLanguage();
  const kind = event.kind !== "review" ? event.kind
    : event.review === "approved" ? "approved" : event.review === "changes_requested" ? "requested" : "review";
  return <>{t(`work.${kind}`).split(/(\{actor\}|\{title\}|\{id\})/).map(part => {
    switch (part) {
      case "{actor}": return <b key="actor">{event.actor?.login ?? event.actorName ?? t("work.someone")}</b>;
      case "{title}": return <em key="title">{event.title}</em>;
      case "{id}": return event.number ? `#${event.number}` : "";
      default: return part;
    }
  })}</>;
}
