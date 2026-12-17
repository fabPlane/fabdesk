import { useState } from "react";
import type { StudioComponent, StudioOffer } from "@fabdesk/protocol";
import { Button } from "../components/ui";
import { asEdit, neutral, type StudioState } from "./useComponentStudio";
import { supplyLines } from "./studio-stock";
import { fitSummary, type summarizeModelWarnings } from "./model-warnings";
import "./component-studio.css";

type Notes = ReturnType<typeof summarizeModelWarnings>;
function bodySource(notes: Notes, ref: string) {
  return notes.sources.find((s) => s.refs.includes(ref))?.kind ?? "Native";
}
function Editor({ s, p, notes }: { s: StudioState; p: StudioComponent; notes: Notes }) {
  const [term, setTerm] = useState(p.mpn || p.lcsc || p.value);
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
      {!!p.nets.length && (
        <details>
          <summary>{p.nets.length} nets</summary>
          {p.nets.join(", ")}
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
            disabled={!!s.task}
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
            disabled={!!s.task}
            onClick={() => void s.save([{ ...asEdit(p), adjustment: null }])}
          >
            Restore original model
          </Button>
        </>
      )}
      {found ? (
        <>
          <p>
            Preview offsets in mm from the original pose. The PCB and manufacturing exports stay
            unchanged.
          </p>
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
        <Button
          variant="primary"
          size="sm"
          disabled={!s.active || !!s.task}
          onClick={() => void s.save([edit])}
        >
          Save changes
        </Button>
        {s.active && (
          <Button size="sm" onClick={() => s.edit(null)}>
            Discard
          </Button>
        )}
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
  return (
    errors +
    (errors === 1 ? " error, " : " errors, ") +
    warnings +
    (warnings === 1 ? " warning" : " warnings")
  );
}

export function ComponentStudio({ s, notes }: { s: StudioState; notes: Notes }) {
  const [page, setPage] = useState<"Overview" | "Parts" | "Supply">("Overview");
  const [filter, setFilter] = useState(""),
    [count, setCount] = useState(5);
  const { fit, query, checks, stock, task } = s;
  const data = query.data,
    parts = data?.parts ?? [],
    identified = parts.filter((p) => (p.mpn || p.lcsc) && !p.issues.length);
  const selected = parts.find((p) => p.ref === s.selection.ref);
  const openPart = (ref: string) => {
    s.selection.select(ref);
    setPage("Parts");
  };
  const lines = supplyLines(parts, count, stock);
  const okLines = lines.filter((l) => l.status === "In stock").length;
  const suggestions = parts.filter((p) => p.suggestion);
  const examples = notes.sources.filter((s) => s.kind === "Candidate" || s.kind === "Community");
  const family = notes.sources.filter((t) => t.kind === "Family").flatMap((t) => t.refs);
  const absent = fit ? parts.filter((p) => !fit.refs.includes(p.ref)) : [];
  const warnings = notes.messages.filter((m) =>
    /review|failed|unavailable|no exact|incomplete/i.test(m),
  );
  const keywords = [...new Set(lines.map((l) => l.keyword).filter((k) => k.length > 1))];
  const go = (next: typeof page) => {
    s.edit(null);
    setPage(next);
  };
  const close = () => {
    s.edit(null);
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
            <h3>Board review</h3>
            <p>
              {parts.length} fitted references · {data.excluded} excluded
            </p>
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
              <span>
                {suggestions.length
                  ? suggestions.length + " assignments to review"
                  : parts.length -
                    identified.length +
                    (parts.length - identified.length === 1
                      ? " unresolved reference"
                      : " unresolved references")}
              </span>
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
            <h4>Electrical checks</h4>
            <p>DRC · {checks?.drc ? checkSummary(checks.drc) : "Unchecked"}</p>
            {checks?.drc && (
              <p>
                {checks.drc.unconnected} unconnected ·{" "}
                {checks.drc.parity === null
                  ? "Parity unchecked"
                  : checks.drc.parity + " parity issues"}
              </p>
            )}
            <p>ERC · {checks?.erc ? checkSummary(checks.erc) : "Unchecked"}</p>
            {!!checks?.notes.length && (
              <details>
                <summary>Check details</summary>
                {checks.notes.map((m, i) => (
                  <p key={i}>{m}</p>
                ))}
              </details>
            )}
            <Button size="sm" disabled={!!task} onClick={() => void s.check()}>
              Run KiCad checks
            </Button>
            <h4>Mechanical fit</h4>
            {fit ? (
              <>
                <p>
                  {parts.length - absent.length} / {parts.length} linked bodies · {family.length}{" "}
                  family matches · {notes.estimates.length} estimates
                </p>
                {examples.map((s) => (
                  <p key={s.url} className="fd-studio-warn">
                    {s.refs.join(", ")}{" "}
                    {s.kind === "Candidate"
                      ? "uses a drawing-based candidate"
                      : "uses community CAD"}{" "}
                    ({s.provider}). Verify fit.
                  </p>
                ))}
                {!!absent.length && (
                  <p className="fd-studio-warn">
                    No linked body for {absent.map((p) => p.ref).join(", ")}
                  </p>
                )}
                <p>{fitSummary(fit)}</p>
                {fit.limited && (
                  <p className="fd-studio-warn">Partial scan. Some pairs only checked by bounds.</p>
                )}
                {fit.pairs.map((v) => (
                  <button
                    key={JSON.stringify([v.left, v.right])}
                    className="fd-studio-line"
                    onClick={() => openPart(v.left)}
                  >
                    <strong>
                      {v.left} × {v.right}
                    </strong>
                    <span>
                      {v.crossing ? "Surface crossing" : "Bounds only"} · {v.depth.toFixed(2)} mm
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
                <p>
                  Component pairs only. Check clearances, accessories and enclosure fit separately.
                </p>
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
            <p>Use Checks for final release review.</p>
          </>
        )}
        {data &&
          page === "Parts" &&
          (selected ? (
            <>
              <Button
                size="sm"
                onClick={() => {
                  s.edit(null);
                  s.selection.clear();
                }}
              >
                All parts
              </Button>
              <Editor s={s} p={selected} notes={notes} />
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
                    disabled={!!task}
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
              <input
                type="search"
                aria-label="Filter parts"
                placeholder="Reference, value, footprint, code…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
              {!s.selection.ready && <p>Waiting for the reference index…</p>}
              {parts
                .filter((p) =>
                  [p.ref, p.mpn, p.lcsc, p.value, p.footprint]
                    .join(" ")
                    .toLowerCase()
                    .includes(filter.toLowerCase()),
                )
                .map((p) => (
                  <button
                    key={p.ref}
                    className="fd-studio-line"
                    disabled={!s.selection.ready}
                    onClick={() => openPart(p.ref)}
                  >
                    <strong>
                      {p.ref}
                      {p.value ? " · " + p.value : ""}
                      <b>{p.issues.length ? "Review" : p.lcsc || p.mpn || "Assign"}</b>
                    </strong>
                    <span>{p.footprint}</span>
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
    </aside>
  );
}
