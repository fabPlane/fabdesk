import { reelOptions, sameDrawingSize } from "./reel-variants";
import { manufacturerDrawing, nominalSize, dimensions, drawingURL } from "./manufacturer-drawing";
import { setTimeout as delay } from "node:timers/promises";
import { registration, validated, registerPads } from "./pad-registration";
import { vendorArchive } from "./vendor-archives";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { SavedFootprint } from "./mechanical";
import type { PartVariants } from "./part-catalog";
import {
  saveRegistration,
  cachedModel,
  cachedRegistration,
  cachedSource,
  downloadModel,
  type ModelFetch,
} from "./stock-model-cache";

import { canMeasure, type AlignmentOptions } from "./model-alignment";
type Options = AlignmentOptions & {
  signal?: AbortSignal;
  localOnly?: boolean;
  fetch?: ModelFetch;
  reportModel?: (
    ref: string,
    part?: string,
    source?: string,
    stage?: "Searching" | "Downloading" | "Aligning",
  ) => void;
  accessories?: readonly { name: string; notes?: string | undefined; ref: string }[];
};
const repo = "adafruit/Adafruit_CAD_Parts";
const raw = "https://raw.githubusercontent.com/" + repo + "/";
const easy = "https://modules.easyeda.com/qAxj6KHrDKw4blvCG8QJPs7Y/";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const pid = (s: string) => /^Adafruit\s+(?:PID\s*)?#?([1-9]\d{0,5})\b/i.exec(s.trim())?.[1];

// Respect a provider refusal across workers and subsequent preview refreshes.
let nextLookup = 0;
// Do not refetch known absent metadata on every local/online preview pair.
// Keep transient network failures out of this bounded, per-transport cache.
const misses = new WeakMap<object, Map<string, number>>();
const cooldown = new WeakMap<object, Map<string, number>>();
class ProviderPaused extends Error {}

// Never request a URL, path or free-form text read from the board.
async function metadata(url: string, opts: Options, keyword?: string, html = false) {
  const provider = new URL(url).hostname;
  const transport = opts.fetch ?? fetch;
  let paused = cooldown.get(transport);
  if (!paused) {
    paused = new Map();
    cooldown.set(transport, paused);
  }
  if ((paused.get(provider) ?? 0) > Date.now()) throw new ProviderPaused();
  // External transports (including the benchmark) own their request schedule.
  if (!opts.fetch && provider === "easyeda.com") {
    const now = Date.now();
    const start = Math.max(now, nextLookup);
    nextLookup = start + 2800;
    if (start > now) await delay(start - now, undefined, { signal: opts.signal });
    if ((paused.get(provider) ?? 0) > Date.now()) throw new ProviderPaused();
  }
  const signal = AbortSignal.any([
    AbortSignal.timeout(15000),
    ...(opts.signal ? [opts.signal] : []),
  ]);
  const init = {
    signal,
    redirect: "error" as const,
    ...(keyword
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ keyword, currentPage: 1, pageSize: 25 }),
        }
      : {}),
  };
  const response = await transport(url, init);
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (response.status === 403 || response.status === 429) {
      const retry = response.headers.get("Retry-After") ?? "";
      const until = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
      paused.set(
        provider,
        Math.max(paused.get(provider) ?? 0, Date.now() + 60000, Number.isFinite(until) ? until : 0),
      );
      throw new ProviderPaused();
    }
    throw Error("Catalog unavailable");
  }
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((bytes += value.length) > 4 * 1024 * 1024) throw Error("Catalog too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return html ? text : JSON.parse(text);
}

export function adafruitAsset(
  tree: { sha: string; truncated: boolean; tree: { path: string; type: string; sha: string }[] },
  id: string,
) {
  if (tree.truncated || !/^[a-f0-9]{40}$/.test(tree.sha)) return;
  const files = tree.tree.filter(
    (f) =>
      f.type === "blob" &&
      f.path.startsWith(id + " ") &&
      /\.st(e)?p$/i.test(f.path) &&
      /^[a-f0-9]{40}$/.test(f.sha),
  );
  if (files.length !== 1) return;
  const file = files[0]!,
    segments = file.path.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) return;
  return { url: raw + tree.sha + "/" + segments.map(encodeURIComponent).join("/"), blob: file.sha };
}
export function supplierAsset(
  data: {
    result?: {
      dataStr?: { head?: { c_para?: Record<string, string> } };
      packageDetail?: { dataStr?: { shape?: string[] } };
    };
  },
  code: string,
  mpn?: string,
) {
  const params = data.result?.dataStr?.head?.c_para;
  if (
    params?.["Supplier Part"] !== code ||
    (mpn && params["Manufacturer Part"]?.trim().toUpperCase() !== mpn.toUpperCase())
  )
    return;
  let layout;
  const ids = new Set<string>();
  for (const shape of data.result?.packageDetail?.dataStr?.shape ?? []) {
    if (!shape.startsWith("SVGNODE~")) continue;
    const attrs = JSON.parse(shape.slice(8)).attrs;
    if (attrs?.c_etype === "outline3D") {
      if (typeof attrs.uuid !== "string" || !/^[a-f0-9]{32}$/.test(attrs.uuid)) return;
      ids.add(attrs.uuid);
      layout = registration(data.result!.packageDetail!.dataStr!.shape!, attrs);
    }
  }
  if (ids.size === 1)
    return { url: easy + [...ids][0], ...(layout ? { registration: layout } : {}) };
}

// A translated catalog description can occupy the MPN field. Require an
// independent order-code match from both providers and a numbered land pattern.
export async function catalogAsset(code: string, mpn: string | undefined, opts: Options) {
  const data = await metadata(
    "https://easyeda.com/api/products/" + code + "/components?version=6.4.19.5",
    opts,
  );
  const exact = supplierAsset(data, code, mpn);
  const base = mpn && /^([A-Z0-9]{5,40})-(?:RL?|TR)\d*$/i.exec(mpn)?.[1];
  const params = data?.result?.dataStr?.head?.c_para;
  if (
    !exact &&
    base &&
    mpn &&
    params?.["Supplier Part"] === code &&
    params["Manufacturer Part"] === mpn
  ) {
    const rows = (await catalogPage(base, opts))?.data?.componentPageInfo?.list;
    for (const row of reelOptions(rows, code, mpn, base)) {
      const other = await metadata(
        "https://easyeda.com/api/products/" + row.componentCode + "/components?version=6.4.19.5",
        opts,
      );
      const asset = supplierAsset(other, row.componentCode, row.componentModelEn);
      if (
        !asset?.registration ||
        !sameDrawingSize(other.result.packageDetail.dataStr.shape, row.componentSpecificationEn)
      )
        continue;
      return {
        ...asset,
        registration: { ...asset.registration, alternate: row.componentCode as string },
      };
    }
  }
  if (exact || !mpn || mpn.length > 160 || !/[\s×*]/.test(mpn)) return exact;
  const asset = supplierAsset(data, code);
  if (!asset?.registration) return;
  const rows = (await catalogPage(code, opts))?.data?.componentPageInfo?.list;
  const matches = Array.isArray(rows) ? rows.filter((r) => r?.componentCode === code) : [];
  if (
    matches.length === 1 &&
    matches[0]?.componentModelEn?.trim().toUpperCase() === mpn.trim().toUpperCase()
  )
    return asset;
}

async function catalogPage(keyword: string, opts: Options) {
  return metadata(
    "https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList",
    opts,
    keyword,
  );
}
// Search one validated identifier. Never submit free-form descriptions.
async function lookupCode(mpn: string, opts: Options) {
  const result = await catalogPage(mpn, opts);
  const codes = new Set<string>();
  for (const row of result?.data?.componentPageInfo?.list ?? []) {
    if (
      row.componentModelEn?.trim().toUpperCase() === mpn.toUpperCase() &&
      /^C[1-9]\d{2,10}$/.test(row.componentCode)
    )
      codes.add(row.componentCode);
  }
  return codes.size === 1 ? [...codes][0] : undefined;
}

export async function discoverModels(
  fps: SavedFootprint[],
  root: string,
  opts: Options,
  eligible: (fp: SavedFootprint) => boolean,
  variants: PartVariants,
  matchPlacement: (
    fp: SavedFootprint,
    digest: string,
  ) => readonly [number, number, number, number] | undefined,
) {
  const warnings: string[] = [];
  let pending = 0;
  const requests = new Map<
    string,
    { id: string; ada: boolean; search?: boolean; mpn?: string; refs: string[]; socket?: number }
  >();
  for (const fp of fps) {
    if (!eligible(fp)) continue;
    const code = fp.lcsc?.trim().toUpperCase(),
      product = pid(fp.mpn || fp.value || "");
    const archive = vendorArchive(fp.mpn || fp.value || "");
    if (archive) {
      const job = requests.get(archive.name) ?? {
        id: archive.name,
        ada: false,
        refs: [] as string[],
      };
      job.refs.push(fp.ref!);
      requests.set(archive.name, job);
      continue;
    }
    const search = !product && !code && !!fp.mpn && /^[a-z0-9][a-z0-9_+./()-]{2,63}$/i.test(fp.mpn);
    if (!product && !search && !/^C[1-9]\d{2,10}$/.test(code ?? "")) continue;
    const id = product ?? (search ? fp.mpn! : code!),
      key = id + "|" + (fp.mpn ?? "");
    const job = requests.get(key) ?? {
      id,
      ada: !!product,
      search,
      ...(fp.mpn ? { mpn: fp.mpn } : {}),
      refs: [] as string[],
    };
    job.refs.push(fp.ref!);
    requests.set(key, job);
  }
  for (const line of opts.accessories ?? []) {
    const id = vendorArchive(line.name)?.name ?? pid(line.name);
    if (!id) continue;
    const ref = /^(J\d+)\b/.exec(line.notes?.trim() ?? "")?.[1];
    const socket = fps.findIndex(
      (fp) =>
        fp.ref === ref &&
        eligible(fp) &&
        fp.placement &&
        fp.value === "MAX98357A" &&
        fp.footprint === "Connector_PinSocket_2.54mm:PinSocket_1x07_P2.54mm_Vertical",
    );
    const mount =
      id === "3006" &&
      socket >= 0 &&
      !fps.some((fp) => fp.ref === ref + "_MODULE") &&
      /MAX98357A/i.test(line.name);
    requests.set("accessory|" + line.ref, {
      id,
      ada: true,
      refs: [line.ref],
      ...(mount ? { socket } : {}),
    });
  }
  let tree: ReturnType<typeof metadata> | undefined;
  // Resolve usable land patterns first when the provider limits the batch.
  const hasPads = new Set(fps.filter((fp) => fp.alignmentPads?.length).map((fp) => fp.ref));
  const queue = [...requests.values()]
    .sort(
      (a, b) =>
        Number(b.refs.some((r) => hasPads.has(r))) - Number(a.refs.some((r) => hasPads.has(r))),
    )
    .values();
  const byRef = new Map(fps.map((fp, index) => [fp.ref, { fp, index }]));
  const transport = opts.fetch ?? fetch;
  const absent = misses.get(transport) ?? new Map<string, number>();
  misses.set(transport, absent);
  const deadline = AbortSignal.timeout(45000);
  async function worker() {
    for (const job of queue) {
      const { id, ada, refs } = job;
      const archive = vendorArchive(id);
      const provider = archive?.provider ?? (ada ? "Adafruit" : "EasyEDA");
      const model = {
        commit: sha("discovery-v1:" + provider).slice(0, 40),
        path: sha((job.search ? "MPN:" : "") + id + "|" + (job.mpn ?? "")),
      };
      let file = cachedModel(model, root),
        url = file && cachedSource(model, root);
      let layout = file && !ada ? validated(cachedRegistration(model, root)) : undefined;
      const missKey = root + "|" + model.commit + "|" + model.path;
      if (!file && (absent.get(missKey) ?? 0) > Date.now()) {
        warnings.push(
          refs.join(", ") + ": no unambiguous STEP model from " + provider + " for " + id + ".",
        );
        continue;
      }
      let transient = false;
      const targets = refs.flatMap((ref) => byRef.get(ref) ?? []);
      if (
        file &&
        url?.startsWith(easy) &&
        !layout &&
        !opts.localOnly &&
        !job.search &&
        !ada &&
        !archive &&
        targets.some(
          ({ fp }) => fp.alignmentPads?.length && !fp.manualDigest && !canMeasure(fp, id),
        )
      ) {
        try {
          opts.reportModel?.(refs.join(", "), id, provider, "Searching");
          const fresh = await catalogAsset(id, job.mpn, {
            ...opts,
            signal: AbortSignal.any([deadline, ...(opts.signal ? [opts.signal] : [])]),
          });
          if (fresh?.url === url && fresh.registration) {
            layout = fresh.registration;
            await saveRegistration(model, root, file, url, layout);
          }
        } catch {
          opts.signal?.throwIfAborted();
        } finally {
          opts.reportModel?.(refs.join(", "));
        }
      }
      if (
        !file &&
        !ada &&
        !archive &&
        !job.search &&
        job.mpn &&
        /^[a-z0-9-]{3,48}$/i.test(job.mpn) &&
        opts.candidates &&
        targets.some(({ fp }) => nominalSize(fp))
      ) {
        const key = { commit: sha("manufacturer-drawing-v1").slice(0, 40), path: model.path };
        let drawing = cachedModel(key, root),
          link = cachedSource(key, root),
          size = dimensions(cachedRegistration(key, root));
        if (!drawing && !opts.localOnly) {
          const network = {
            ...opts,
            signal: AbortSignal.any([deadline, ...(opts.signal ? [opts.signal] : [])]),
          };
          try {
            opts.reportModel?.(refs.join(", "), job.mpn, "JLCPCB", "Searching");
            const rows = (await catalogPage(id, network))?.data?.componentPageInfo?.list;
            const found = await manufacturerDrawing(id, job.mpn, rows, (url) =>
              metadata(url, network, undefined, true),
            );
            if (found) {
              opts.reportModel?.(refs.join(", "), job.mpn, "TRACO Power", "Downloading");
              drawing = await downloadModel({ ...key, discovered: found }, root, network);
              link = found.url;
              size = found.registration;
            }
          } catch {
            opts.signal?.throwIfAborted();
            transient = true;
            warnings.push(refs.join(", ") + ": manufacturer lookup unavailable.");
          } finally {
            opts.reportModel?.(refs.join(", "));
          }
        }
        if (drawing && link && drawingURL(link) && size) {
          for (const { index, fp } of targets)
            if (nominalSize(fp))
              opts.candidates.push({
                index,
                file: drawing,
                provider: "TRACO Power",
                url: link,
                id: job.mpn,
                dimensions: size,
              });
          if (targets.every(({ fp }) => nominalSize(fp))) continue;
        }
      }
      if (!file && opts.localOnly) {
        pending++;
        continue;
      }
      try {
        if (!file) {
          const network = {
            ...opts,
            signal: AbortSignal.any([deadline, ...(opts.signal ? [opts.signal] : [])]),
          };
          network.signal.throwIfAborted();
          opts.reportModel?.(refs.join(", "), id, job.search ? "JLCPCB" : provider, "Searching");
          const code = job.search ? await lookupCode(id, network) : id;
          const discovered = archive
            ? { url: archive.url, zip: archive }
            : ada
              ? adafruitAsset(
                  await (tree ??= metadata(
                    "https://api.github.com/repos/" + repo + "/git/trees/main?recursive=1",
                    network,
                  )),
                  id,
                )
              : code && (await catalogAsset(code, job.mpn, network));
          if (!discovered) {
            if (!transient && !ada && !archive) {
              if (absent.size >= 2048) absent.delete(absent.keys().next().value!);
              absent.set(missKey, Date.now() + 300000);
            }
            warnings.push(
              refs.join(", ") + ": no unambiguous STEP model from " + provider + " for " + id + ".",
            );
            continue;
          }
          url = discovered.url;
          if ("registration" in discovered) layout = validated(discovered.registration);
          opts.reportModel?.(refs.join(", "), id, provider, "Downloading");
          file = await downloadModel({ ...model, discovered }, root, network);
        }
        if (
          !file ||
          !url ||
          (archive
            ? url !== archive.url || basename(file, ".step") !== archive.digest
            : !url.startsWith(ada ? raw : easy))
        )
          throw Error("No asset");
        // Adafruit 3006 has a seven-pin row at y=2.54. Only the measured revision
        // can sit on the socket. Unknown origins never replace board geometry.
        if (
          job.socket !== undefined &&
          basename(file) === "bdc3c4c3dcbb7402eb73427a87efb1fe99a8b674fa7217ac56fc2315b027ec93.step"
        ) {
          const fp = fps[job.socket]!;
          variants.set(job.socket, {
            path: file,
            declared: "",
            placement: [-2.54, 1.27, 10.485, 90],
            ref: fp.ref + "_MODULE",
            kind: "Manufacturer",
            provider,
            url,
            socket: fp.placement!,
          });
        } else {
          // New order codes can reuse an already measured asset only when
          // the exported STEP bytes AND the board footprint agree.
          const unmatched = refs.filter((ref) => {
            if (ada && !archive) return true;
            const index = fps.findIndex((fp) => fp.ref === ref),
              fp = fps[index]!;
            if (!fp || !eligible(fp)) return true;
            const digest = basename(file!, ".step");
            // Only the exact content-addressed candidate the user chose may
            // replace a fallback. Never accept a path or URL from a sidecar.
            if (provider === "EasyEDA" && fp.manualDigest === digest) {
              variants.set(index, {
                ref,
                kind: "Supplier",
                provider,
                url: url!,
                placement: [0, 0, 0, 0],
                path: file!,
                declared: fp.models[0]?.declared ?? "",
              });
              warnings.push(
                ref + ": manual STEP preview. Placement needs review. " + url + " #" + digest,
              );
              return false;
            }
            const placement = matchPlacement(fp, digest);
            const fit = layout && !placement && registerPads(fp, layout) ? layout : undefined;
            if (!placement && opts.candidates && (fit || canMeasure(fp, id))) {
              opts.candidates.push({
                index,
                file: file!,
                provider: fit?.alternate ? "EasyEDA reel variant " + fit.alternate : provider,
                url: url!,
                id,
                ...(fit ? { registration: fit } : {}),
              });
              return false;
            }
            if (!placement) return true;
            variants.set(index, {
              ref,
              kind: "Supplier",
              provider,
              url: url!,
              placement,
              path: file!,
              declared: fp.models[0]?.declared ?? "",
            });
            return false;
          });
          if (unmatched.length)
            warnings.push(
              unmatched.join(", ") +
                ": cached " +
                provider +
                " STEP for " +
                id +
                ". Placement needs review. " +
                url +
                (provider === "EasyEDA" ? " #" + basename(file!, ".step") : ""),
            );
        }
      } catch (error) {
        opts.signal?.throwIfAborted();
        pending++;
        warnings.push(
          refs.join(", ") +
            ": " +
            provider +
            (error instanceof ProviderPaused
              ? " catalog paused after refusing requests. Retry later."
              : " CAD lookup failed. Kept existing geometry."),
        );
      } finally {
        opts.reportModel?.(refs.join(", "));
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, requests.size) }, worker));
  return { pending, warnings };
}
