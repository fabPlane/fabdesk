import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { StudioComponent, StudioOffer } from "@fabdesk/protocol";
import { Button } from "../components/ui";
import { asEdit, neutral, type StudioState } from "./useComponentStudio";
import { netIndex, findParts } from "./studio-parts";
import { supplyLines } from "./studio-stock";
import { fitSummary, type summarizeModelWarnings } from "./model-warnings";
import "./component-studio.css";

type Notes = ReturnType<typeof summarizeModelWarnings>;
function bodySource(notes: Notes, ref: string) {
  return notes.sources.find((s) => s.refs.includes(ref))?.kind ?? "Native";
}
function Editor({
  s,
  p,
  notes,
  nets,
  trace,
}: {
  s: StudioState;
  p: StudioComponent;
  notes: Notes;
  nets: ReturnType<typeof netIndex>;
  trace: (net: string) => void;
}) {
  const [term, setTerm] = useState(p.mpn || p.lcsc || p.value);
  const connected = [...new Set(p.nets)].filter((n) => nets.has(n));
  const edit = s.active ?? asEdit(p),
    a = edit.adjustment ?? neutral;
  const found =
    s.fit?.refs.includes(p.ref) &&
    (!p.adjustment?.candidate || notes.manual.get(p.ref) === p.adjustment.candidate);
  const candidate = notes.candidates.get(p.ref);
  const manual = notes.manual.get(p.ref);
  const update = (delta: Partial<typeof a>) => s.edit({ ...edit, adjustment: { ...a, ...delta } });
  const choose = (o: StudioOffer) => s.edit({ ...edit, mpn: o.mpn, lcsc: o.code });
  return (
    <>
      <h3>
        {p.ref}
        {p.value ? " · " + p.value : ""}
      </h3>
      <p>{p.footprint}</p>
      <p>
        {p.side} · {p.pins} pads · {p.sources.join(" + ")}
      </p>
      {p.manufacturer && <p>{p.manufacturer}</p>}
      {p.datasheet && /^https:\/\//i.test(p.datasheet) && (
        <a target="_blank" rel="noreferrer" href={p.datasheet}>
          Datasheet
        </a>
      )}
      {connected.length > 0 && (
        <details className="fd-studio-nets" open={connected.length <= 4}>
          <summary>Connections ({connected.length})</summary>
          <div>
            {connected.map((n) => {
              const count = nets.get(n)!.size;
              return (
                <button
                  key={n}
                  aria-label={"Show " + count + " parts on " + n}
                  title={"Show parts on " + n}
                  onClick={() => trace(n)}
                >
                  {n}
                  <span>{count}</span>
                </button>
              );
            })}
          </div>
        </details>
      )}
      {p.issues.map((m) => (
        <p className="fd-studio-warn" key={m}>
          {m}
        </p>
      ))}
      <h4>Component identity</h4>
      {s.stock?.items
        .find((i) => i.keyword === p.mpn && !p.lcsc)
        ?.offers.filter((o) => o.mpn.toUpperCase() === p.mpn.toUpperCase())
        .map((o) => (
          <button key={o.code} className="fd-studio-line" onClick={() => choose(o)}>
            <strong>
              {o.code} · {o.mpn}
            </strong>
            <span>
              Check package and pinout · {o.package} · {o.stock ?? "?"} in stock
            </span>
          </button>
        ))}
      <div className="fd-studio-grid">
        <label>
          Manufacturer part
          <input value={edit.mpn} onChange={(e) => s.edit({ ...edit, mpn: e.target.value })} />
        </label>
        <label>
          LCSC code
          <input
            value={edit.lcsc}
            onChange={(e) => s.edit({ ...edit, lcsc: e.target.value.toUpperCase() })}
          />
        </label>
      </div>
      {p.suggestion && (
        <Button
          size="sm"
          onClick={() =>
            s.edit({ ...edit, mpn: p.suggestion!.mpn || p.mpn, lcsc: p.suggestion!.lcsc })
          }
        >
          Use {p.suggestion.lcsc} from {p.suggestion.file}
        </Button>
      )}
      <details>
        <summary>Find a JLCPCB part</summary>
        <p>Check package, pinout and ratings before choosing a replacement.</p>
        <form
          className="fd-studio-row"
          onSubmit={(e) => {
            e.preventDefault();
            void s.lookup([term.trim()], p.ref);
          }}
        >
          <input
            aria-label="Catalog keyword"
            value={term}
            maxLength={120}
            onChange={(e) => setTerm(e.target.value)}
          />
          <Button type="submit" size="sm" disabled={!!s.task || term.trim().length < 2}>
            Search
          </Button>
        </form>
        {s.search?.items.map((i) =>
          i.offers.length ? (
            i.offers.map((o) => (
              <button className="fd-studio-line" key={o.code} onClick={() => choose(o)}>
                <strong>
                  {o.code} · {o.mpn}
                </strong>
                <span>
                  {o.package} · {o.brand} · {o.stock ?? "?"} in stock
                </span>
              </button>
            ))
          ) : (
            <p key={i.keyword}>{i.error ?? "No results"}</p>
          ),
        )}
      </details>
      <h4>3D placement {found ? "· " + bodySource(notes, p.ref) : ""}</h4>
      {candidate && !p.adjustment?.candidate && s.fit && (
        <>
          <p className="fd-studio-warn">
            A cached supplier model needs alignment. Load it at the footprint origin to adjust its
            pose.
          </p>
          <Button
            size="sm"
            disabled={!!s.task || !!s.active}
            onClick={() => void s.save([{ ...asEdit(p), adjustment: { ...neutral, candidate } }])}
          >
            Load for alignment
          </Button>
        </>
      )}
      {p.adjustment?.candidate && (
        <>
          <p className="fd-studio-warn">
            {!s.fit
              ? "Loading preview geometry..."
              : manual
                ? "Manual placement. Verify pins and orientation."
                : "The selected model is unavailable. Offsets suspended."}
          </p>
          <Button
            size="sm"
            disabled={!!s.task || !!s.active}
            onClick={() => void s.save([{ ...asEdit(p), adjustment: null }])}
          >
            Restore original model
          </Button>
        </>
      )}
      {found ? (
        <>
          <p>Preview only. No PCB changes.</p>
          <div className="fd-studio-grid">
            {(["x", "y", "z", "turn"] as const).map((k) => (
              <label key={k}>
                {k === "turn" ? "Rotate °" : k.toUpperCase() + " mm"}
                <input
                  type="number"
                  step={k === "turn" ? 1 : 0.1}
                  value={a[k]}
                  onChange={(e) => {
                    const n = e.target.valueAsNumber;
                    if (Number.isFinite(n)) update({ [k]: n });
                  }}
                />
              </label>
            ))}
          </div>
          <div className="fd-studio-row">
            <Button size="sm" onClick={() => update({ turn: (a.turn + 90) % 360 })}>
              Rotate 90°
            </Button>
            <Button size="sm" aria-pressed={a.flip} onClick={() => update({ flip: !a.flip })}>
              Flip X
            </Button>
            <Button
              size="sm"
              onClick={() =>
                s.edit({ ...edit, adjustment: manual ? { ...neutral, candidate: manual } : null })
              }
            >
              Reset pose
            </Button>
          </div>
        </>
      ) : (
        <p>
          {s.fit
            ? candidate
              ? "Load the cached model to enable placement controls."
              : "No reference-linked body to adjust. Try assigning an exact part."
            : "Waiting for 3D geometry…"}
        </p>
      )}
      <div className="fd-studio-row">
        {p.saved && !s.active && (
          <Button
            size="sm"
            disabled={!!s.task}
            onClick={() => void s.save([{ ...edit, mpn: "", lcsc: "", adjustment: null }])}
          >
            Clear override
          </Button>
        )}
      </div>
    </>
  );
}

function checkSummary({ errors, warnings }: { errors: number; warnings: number }) {
  return [
    errors && errors + (errors === 1 ? " error" : " errors"),
    warnings && warnings + (warnings === 1 ? " warning" : " warnings"),
  ]
    .filter(Boolean)
    .join(", ");
}

export function ComponentStudio({ s, notes, fitRequest, onFitShown }: {
  s: StudioState;
  notes: Notes;
  fitRequest?: number;
  onFitShown?: () => void;
}) {
  const [page, setPage] = useState<"Overview" | "Parts" | "Supply">(
    s.active ? "Parts" : "Overview",
  );
  const fitHeading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (!fitRequest) return;
    if (page !== "Overview") {
      setPage("Overview");
    } else if (fitHeading.current) {
      fitHeading.current.scrollIntoView({ block: "start" });
      fitHeading.current.focus({ preventScroll: true });
      onFitShown?.();
    }
  }, [fitRequest, page, onFitShown]);
  const [net, setNet] = useState<string | null>(null);
  const [filter, setFilter] = useState(""),
    [count, setCount] = useState(5);
  const { fit, query, checks, stock, task } = s;
  const data = query.data,
    parts = data?.parts ?? [],
    identified = parts.filter((p) => (p.mpn || p.lcsc) && !p.issues.length);
  const nets = useMemo(() => netIndex(parts), [data?.parts]);
  const matches = useMemo(() => findParts(parts, filter, net), [data?.parts, filter, net]);
  const selected = parts.find((p) => p.ref === s.selection.ref);
  const exact = matches[0]?.matches.find((n) => n.toLowerCase() === filter.trim().toLowerCase());
  const commonNet =
    net === null && exact && matches.every((m) => m.matches.includes(exact)) ? exact : undefined;
  const active = s.active;
  const openPart = (ref: string) => {
    s.selection.select(ref);
    setPage("Parts");
  };
  const lines = supplyLines(parts, count, stock);
  const okLines = lines.filter((l) => l.status === "In stock").length;
  const suggestions = parts.filter((p) => p.suggestion);
  const examples = notes.sources.filter((s) => s.kind === "Candidate" || s.kind === "Community" || s.kind === "Illustration");
  const family = notes.sources.filter((t) => t.kind === "Family").flatMap((t) => t.refs);
  const speaker = notes.messages.find(m => m.startsWith("Speaker placement"));
  const absent = fit ? parts.filter((p) => !fit.refs.includes(p.ref)) : [];
  const warnings = notes.messages.filter((m) =>
    /review|failed|unavailable|no exact|incomplete/i.test(m),
  );
  const keywords = [...new Set(lines.map((l) => l.keyword).filter((k) => k.length > 1))];
  const go = (next: typeof page) => {
    setPage(next);
  };
  const close = () => {
    s.setOpen(false);
  };
  return (
    <aside
      className="fd-studio"
      aria-label="Manufacturing readiness"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          close();
        }
      }}
    >
      <header>
        <strong>Manufacturing readiness</strong>
        <Button aria-label="Close readiness" size="sm" variant="ghost" onClick={close}>
          ×
        </Button>
      </header>
      <nav aria-label="Readiness sections">
        {(["Overview", "Parts", "Supply"] as const).map((t) => (
          <button key={t} aria-pressed={page === t} onClick={() => go(t)}>
            {t}
          </button>
        ))}
      </nav>
      {s.pending?.size ? (
        <div className="fd-draft-strip">
          <span role="status">{s.pending.size} unsaved</span>
          {[...s.pending.keys()].map((ref) => (
            <button
              key={ref}
              disabled={!s.selection.ready}
              aria-label={"Edit unsaved " + ref}
              aria-pressed={page === "Parts" && selected?.ref === ref}
              onClick={() => openPart(ref)}
            >
              {ref}
            </button>
          ))}
        </div>
      ) : null}
      {s.staleDrafts && (
        <div role="alert" className="fd-draft-strip">
          Board changed. Previous edits are out of date.
          <Button size="sm" onClick={s.clearStale}>
            Dismiss
          </Button>
        </div>
      )}
      <div
        className="fd-studio-content"
        key={page + (page === "Parts" ? (selected?.ref ?? "") : "")}
      >
        {query.isPending && <p role="status">Reading board…</p>}
        {query.error && <p role="alert">{query.error.message}</p>}
        {s.failure && (
          <p className="fd-studio-warn" role="alert">
            {s.failure}
          </p>
        )}
        {task && <p role="status">{task}…</p>}
        {(s.failure || query.error) && (
          <Button size="sm" onClick={() => void query.refetch()}>
            Refresh inputs
          </Button>
        )}
        {data && page === "Overview" && (
          <>
            {notes.messages.filter(m => /^Speaker placement (missing|inferred)/.test(m)).map(m =>
              <p key={m} className="fd-studio-warn">{m}</p>)}
            {!!data.excluded && <p>{data.excluded} excluded from this board</p>}
            {data.notices.map((m) => (
              <p key={m} className="fd-studio-warn">
                {m}
              </p>
            ))}
            <button className="fd-studio-line" onClick={() => go("Parts")}>
              <strong>
                Component identity{" "}
                <b>
                  {identified.length} / {parts.length}
                </b>
              </strong>
              {!!suggestions.length ? (
                <span>{suggestions.length} CSV matches to review</span>
              ) : (
                parts.length !== identified.length && (
                  <span className="fd-studio-warn">
                    {parts.length - identified.length} to review
                  </span>
                )
              )}
            </button>
            <button className="fd-studio-line" onClick={() => go("Supply")}>
              <strong>
                JLCPCB sourcing <b>{stock ? okLines + " / " + lines.length : "Check stock"}</b>
              </strong>
              <span>
                {lines.length} {lines.length === 1 ? "group" : "groups"} for {count}{" "}
                {count === 1 ? "board" : "boards"}
              </span>
            </button>
            <div className="fd-studio-heading">
              <h4>Electrical checks</h4>
              <Button size="sm" disabled={!!task} onClick={() => void s.check()}>
                Run KiCad checks
              </Button>
            </div>
            {!checks && !task && <p>DRC and ERC not run</p>}
            {checks && (
              <div className="fd-check-results">
                {(["drc", "erc"] as const).map((kind) => {
                  const c = checks[kind];
                  const extra =
                    kind === "drc" && checks.drc && (checks.drc.unconnected || checks.drc.parity);
                  return (
                    <div key={kind}>
                      <span>{kind.toUpperCase()}</span>
                      <strong
                        className={
                          !c || c.errors || c.warnings || extra ? "fd-studio-warn" : "fd-check-ok"
                        }
                      >
                        {!c
                          ? "Unavailable"
                          : c.errors || c.warnings
                            ? checkSummary(c)
                            : extra
                              ? "Review"
                              : "Passed"}
                      </strong>
                    </div>
                  );
                })}
                {checks.drc && (checks.drc.unconnected > 0 || checks.drc.parity !== 0) && (
                  <p className="fd-studio-warn">
                    {[
                      checks.drc.unconnected > 0 && checks.drc.unconnected + " unconnected",
                      checks.drc.parity === null
                        ? "Parity unchecked"
                        : checks.drc.parity > 0 && checks.drc.parity + " parity issues",
                    ]
                      .filter(Boolean)
                      .join(" / ")}
                  </p>
                )}
              </div>
            )}
            {!!checks?.notes.length && (
              <details open>
                <summary>Check details</summary>
                {checks.notes.map((m, i) => {
                  const [label, ...lines] = m.split("\n");
                  return (
                    <div className="fd-check-item" key={i}>
                      <strong>{label}</strong>
                      {lines.map((l, j) => (
                        <div key={j}>{l}</div>
                      ))}
                    </div>
                  );
                })}
              </details>
            )}
            <h4 ref={fitHeading} tabIndex={-1}>Mechanical fit</h4>
            {speaker && <p className="fd-studio-warn">{speaker}</p>}
            {fit ? (
              <>
                <p>
                  {parts.length - absent.length} / {parts.length} linked bodies
                  {family.length > 0 ? " \u00b7 " + family.length + " family matches" : ""}
                  {notes.estimates.length > 0
                    ? " \u00b7 " + notes.estimates.length + " estimated"
                    : ""}
                </p>
                {!!absent.length && (
                  <p className="fd-studio-warn">
                    No linked body for {absent.map((p) => p.ref).join(", ")}
                  </p>
                )}
                <p className={fit.pairs.length || absent.length ? "fd-studio-warn" : undefined}>
                  {fit.pairs.some(p => p.crossing) ? "Model surfaces intersect. Verify placement before ordering."
                    : !fit.pairs.length && (absent.length || speaker?.startsWith("Speaker placement missing"))
                      ? "Fit check incomplete." : fitSummary(fit)}
                </p>
                {fit.limited && (
                  <p className="fd-studio-warn">Partial scan. Some pairs may be unchecked.</p>
                )}
                {fit.pairs.map((v) => (
                  <button
                    key={JSON.stringify([v.left, v.right])}
                    className="fd-studio-line"
                    disabled={!v.ref} onClick={() => v.ref && openPart(v.ref)}
                  >
                    <strong>
                      {v.left} × {v.right}
                    </strong>
                    <span>
                      {v.crossing ? "Surfaces intersect" : "Bounds only"} · {v.depth.toFixed(2)} mm
                      box overlap
                    </span>
                  </button>
                ))}
                {!!notes.review.size && (
                  <details>
                    <summary>{notes.review.size} placements to review</summary>
                    {[...notes.review].map((ref) => (
                      <Button key={ref} size="sm" onClick={() => openPart(ref)}>
                        {ref}
                      </Button>
                    ))}
                  </details>
                )}
                {!!examples.length && (
                  <div className="fd-studio-review">
                    <strong>Verify fit</strong>
                    {examples.map((source) => (
                      <div key={source.url}>
                        {source.refs.join(", ")} ·{" "}
                        {source.kind === "Community" ? "Community CAD" : source.kind} (
                        {source.provider})
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <p>Waiting for current 3D bodies…</p>
            )}
            {!!warnings.length && (
              <details>
                <summary>Model warnings ({warnings.length})</summary>
                {warnings.map((w, i) => (
                  <p key={i}>{w}</p>
                ))}
              </details>
            )}
            <details>
              <summary>Review scope</summary>
              <p>
                Collision checks cover linked component pairs. Check enclosure and accessories
                separately. Use Checks for final release review.
              </p>
            </details>
          </>
        )}
        {data &&
          page === "Parts" &&
          (selected ? (
            <>
              <Button
                size="sm"
                onClick={() => {
                  s.selection.clear();
                }}
              >
                {net !== null || filter.trim() ? "Back to results" : "All parts"}
              </Button>
              <fieldset className="fd-studio-editor" disabled={task === "Saving"}>
                <Editor
                  s={s}
                  p={selected}
                  notes={notes}
                  nets={nets}
                  trace={(name) => {
                    setNet(name);
                    setFilter("");
                    s.selection.clear();
                  }}
                />
              </fieldset>
            </>
          ) : (
            <>
              {!!suggestions.length && (
                <details>
                  <summary>Review {suggestions.length} CSV matches</summary>
                  <p>
                    Matched by reference. Verify each part against its footprint before applying.
                  </p>
                  {suggestions.map((p) => (
                    <p key={p.ref}>
                      {p.ref}
                      {p.value ? " · " + p.value : ""} → {p.suggestion!.lcsc} · {p.suggestion!.mpn}
                    </p>
                  ))}
                  <Button
                    size="sm"
                    disabled={!!task || suggestions.some((p) => s.pending?.has(p.ref))}
                    onClick={() =>
                      void s.save(
                        suggestions.map((p) => ({
                          ...asEdit(p),
                          mpn: p.suggestion!.mpn || p.mpn,
                          lcsc: p.suggestion!.lcsc,
                        })),
                      )
                    }
                  >
                    Apply reviewed matches
                  </Button>
                </details>
              )}
              {net !== null ? (
                <div className="fd-studio-net-filter">
                  <strong>Net · {net}</strong>
                  <Button size="sm" onClick={() => setNet(null)}>
                    All parts
                  </Button>
                </div>
              ) : (
                <input
                  type="search"
                  aria-label="Filter parts"
                  placeholder="Find a part, code or net"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
              )}
              {!s.selection.ready && <p>Waiting for the reference index…</p>}
              <div role="status" className="fd-parts-summary">
                {commonNet && <strong>Net {commonNet} / </strong>}
                {matches.length
                  ? matches.length + (matches.length === 1 ? " part" : " parts")
                  : "No matching parts"}
              </div>
              {!matches.length && net === null && !!filter && (
                <Button size="sm" onClick={() => setFilter("")}>
                  Clear search
                </Button>
              )}
              {matches.map(({ part: p, matches: names }) => (
                <button
                  key={p.ref}
                  className="fd-studio-line"
                  disabled={!s.selection.ready}
                  onClick={() => openPart(p.ref)}
                >
                  <strong>
                    {p.ref}
                    {p.value ? " \u00b7 " + p.value : ""}
                    <b>{p.issues.length ? "Review" : p.lcsc || p.mpn || "Assign"}</b>
                  </strong>
                  {net === null && !commonNet && names.length > 0 && (
                    <span className="fd-net-match">
                      {names.slice(0, 3).join(", ")}
                      {names.length > 3 ? " +" + (names.length - 3) : ""}
                    </span>
                  )}
                  <span title={p.footprint}>{p.footprint.split(":").pop() || p.footprint}</span>
                </button>
              ))}
            </>
          ))}
        {data && page === "Supply" && (
          <>
            <h3>JLCPCB catalog</h3>
            <p>Lookup sends only the listed codes or part numbers to JLCPCB.</p>
            <div className="fd-studio-row">
              <label>
                Boards
                <input
                  type="number"
                  min={1}
                  max={10000}
                  value={count}
                  onChange={(e) =>
                    setCount(Math.min(10000, Math.max(1, Math.floor(Number(e.target.value)))))
                  }
                />
              </label>
              <Button
                size="sm"
                variant="primary"
                disabled={!!task || !keywords.length}
                onClick={() => void s.lookup(keywords)}
              >
                Check stock
              </Button>
            </div>
            {stock && (
              <>
                <p>
                  {new Date(stock.at).toLocaleString()} · {okLines}/{lines.length} in stock
                </p>
                <h3>
                  {lines.some((l) => l.total !== null)
                    ? "$" + lines.reduce((sum, l) => sum + (l.total ?? 0), 0).toFixed(2) + " USD"
                    : "No confirmed prices"}
                </h3>
                <p>
                  Parts subtotal for {lines.filter((l) => l.total !== null).length} of{" "}
                  {lines.length} groups. Excludes loss, minimums, assembly and shipping. Confirm
                  availability and fit at checkout.
                </p>
              </>
            )}
            {lines.map(({ group, keyword, needed, offer, status, total }) => (
              <button
                key={group[0]!.key}
                className="fd-studio-line"
                onClick={() => openPart(group[0]!.ref)}
              >
                <strong>
                  {keyword || "Assign code"}
                  <b className={status !== "In stock" ? "fd-studio-warn" : ""}>{status}</b>
                </strong>
                <span>
                  {group.map((p) => p.ref).join(", ")} · {needed} needed
                </span>
                {offer && (
                  <>
                    <span>
                      {offer.mpn} · {offer.package} ·{" "}
                      {offer.library === "base"
                        ? "Basic"
                        : offer.library === "expand"
                          ? "Extended"
                          : offer.library}
                    </span>
                    <span>
                      {offer.stock ?? "?"} available · min {offer.minimum ?? "?"} · loss{" "}
                      {offer.loss ?? "?"}
                      {total !== null ? " · $" + total.toFixed(3) : ""}
                    </span>
                  </>
                )}
              </button>
            ))}
          </>
        )}
      </div>
      {page === "Parts" && selected && active && (
        <div className="fd-studio-actions">
          <Button
            variant="primary"
            size="sm"
            disabled={!!task}
            onClick={() => void s.save([active])}
          >
            Save {selected.ref}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={task === "Saving"}
            onClick={() => s.edit(null)}
          >
            Discard
          </Button>
        </div>
      )}
    </aside>
  );
}
