import type { Message } from "@fabdesk/protocol";
import { splitAgentError } from "@fabdesk/client-core";

type SplitTail = { activity: Message | null; answer: Message | null; failure: boolean };

// Event updates replace Message objects instead of mutating them. Weak keys avoid
// retaining old threads and keep the folded history stable across streamed deltas.
const splitTails = new WeakMap<Message, SplitTail>();

function splitTail(last: Message): SplitTail {
  const cached = splitTails.get(last);
  if (cached) return cached;
  // A failed run's recovery instructions must remain visible outside collapsed activity.
  const finalText = last.parts.length ? last.parts.at(-1) : null;
  const failure = !!(finalText?.type === "text" ? splitAgentError(finalText.text) : !last.parts.length ? splitAgentError(last.contentMd) : null);
  let result: SplitTail;
  if (!last.parts.length) {
    result = { activity: null, answer: last.contentMd.trim() ? last : null, failure };
  } else {
    let boundary = last.parts.length;
    while (boundary > 0 && ["text", "image"].includes(last.parts[boundary - 1]!.type)) boundary--;
    const tail = last.parts.slice(boundary);
    result = {
      activity: tail.length && boundary ? { ...last, parts: last.parts.slice(0, boundary), contentMd: "" } : null,
      answer: tail.length ? { ...last, parts: tail, contentMd: tail.filter(p => p.type === "text").map(p => p.text).join("\n\n") } : null,
      failure,
    };
  }
  splitTails.set(last, result);
  return result;
}

/** Preserve the trailing answer; never invent a final answer when a run ends in a tool. */
export function splitCompletedActivity(messages: Message[], interrupted = false): { history: Message[]; answer: Message | null } {
  const last = messages.at(-1);
  if (!last) return { history: messages, answer: null };
  const { activity, answer, failure } = splitTail(last);
  if (!answer || (interrupted && !failure)) return { history: messages, answer: null };
  const history = messages.slice(0, -1);
  if (activity) history.push(activity);
  return { history, answer };
}
