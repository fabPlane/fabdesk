import { FabplaneApiError } from "./errors";
import { DEFAULT_API_ORIGIN, normalizeOrigin } from "./origin";
import type {
  Cart,
  CartItem,
  CartItemInput,
  CartSummary,
  CreateCartInput,
  CreateDestinationInput,
  Destination,
  InventoryImage,
  InventoryItem,
  InventoryItemInput,
  InventoryQuery,
  Org,
  UpdateCartInput,
} from "@fabdesk/protocol";
export { FabplaneApiError, isFabplaneApiError } from "./errors";
type ListCartsQuery = { repo?: string; projectId?: string };
export type UploadImageOptions = { source?: string; sourceUrl?: string };
export type ImageUpload = {
  data: Uint8Array | ArrayBuffer | Blob;
  contentType: string;
  filename?: string;
};
export type TelemetryEventName =
  | "app.active"
  | "app_open"
  | "project_created"
  | "ai_run"
  | "export";

export type TelemetryEventProperties = {
  appVersion: string;
  os: "darwin" | "linux" | "win32" | "other";
  authMode: "local" | "fabplane";
  arch?: string;
  draft?: boolean;
  agentId?: string;
  exportTool?: string;
};

/** One product-analytics event. Identifiers are SHA-256 hex, never the raw UUID. */
export type TelemetryEvent = {
  uuid: string;
  event: TelemetryEventName;
  timestamp: string;
  installId: string;
  properties: TelemetryEventProperties;
  accountId?: string;
};

export type TelemetryEventsResponse = { accepted: number };
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface FabplaneClientOptions {
  /** API origin; default `https://api.fabplane.com`. */
  origin?: string;
  /** Bearer token: `fpk_…` personal API token or `fpd_…` device token. */
  token?: string;
  fetch?: FetchLike;
  /** Extra headers sent with every request (e.g. a `user-agent`). */
  headers?: Record<string, string>;
}
type Query = Record<string, string | number | boolean | undefined | null>;

type RequestOptions = {
  query?: Query;
  json?: unknown;
  body?: NonNullable<RequestInit["body"]>;
  headers?: Record<string, string>;
  /** Do not send the bearer token. */
  anonymous?: boolean;
  redirect?: NonNullable<RequestInit["redirect"]>;
  signal?: AbortSignal;
};

const enc = encodeURIComponent;

function toBlob(image: ImageUpload): Blob {
  if (image.data instanceof Blob) {
    return image.data.type === image.contentType
      ? image.data
      : new Blob([image.data], { type: image.contentType });
  }
  const bytes = image.data instanceof Uint8Array ? image.data : new Uint8Array(image.data);
  return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: image.contentType });
}

function extensionFor(contentType: string): string {
  const sub = contentType.split("/")[1]?.split(";")[0]?.trim() ?? "bin";
  return sub === "jpeg" ? "jpg" : sub;
}
export class FabplaneClient {
  readonly origin: string;
  token: string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly extraHeaders: Record<string, string>;

  constructor(options: FabplaneClientOptions = {}) {
    this.origin = normalizeOrigin(options.origin ?? DEFAULT_API_ORIGIN);
    this.token = options.token;
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.extraHeaders = options.headers ?? {};
  }

  url(path: string, query?: Query): string {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined || v === null || v === "") continue;
      qs.set(k, String(v));
    }
    const s = qs.toString();
    return `${this.origin}${path}${s ? `?${s}` : ""}`;
  }

  /** Low-level request: returns the raw `Response` (no status check). */
  async raw(method: string, path: string, opts: RequestOptions = {}): Promise<Response> {
    const headers: Record<string, string> = { accept: "application/json", ...this.extraHeaders };
    if (this.token && !opts.anonymous) headers["authorization"] = `Bearer ${this.token}`;
    let body: RequestInit["body"] | undefined = opts.body;
    if (opts.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.json);
    }
    Object.assign(headers, opts.headers ?? {});
    return this.fetchImpl(this.url(path, opts.query), {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(opts.redirect ? { redirect: opts.redirect } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  /** Sends a request and parses the answer: JSON → object, 204 → undefined, other → text. */
  async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const res = await this.raw(method, path, opts);
    if (!res.ok) throw await FabplaneApiError.fromResponse(res, method, path);
    return (await parseBody(res)) as T;
  }

  /** Signed-in project membership; native files never use anonymous requests. */
  listSharedProjects(): Promise<unknown> {
    return this.request("GET", "/v1/private/shared-projects");
  }
  listContributionBoards(projectId: string): Promise<unknown> {
    return this.request("GET", `/v1/private/shared-projects/${enc(projectId)}/boards`);
  }
  downloadBoardSource(projectId: string, boardId: string): Promise<unknown> {
    return this.request(
      "GET",
      `/v1/private/shared-projects/${enc(projectId)}/boards/${enc(boardId)}/source`,
    );
  }
  publishBoardRevision(projectId: string, boardId: string, input: unknown): Promise<unknown> {
    return this.request(
      "PUT",
      `/v1/private/shared-projects/${enc(projectId)}/boards/${enc(boardId)}/revisions`,
      { json: input },
    );
  }
  /** Owner-scoped sharing settings, keyed by the desktop's stable project ID. */
  getProjectShare(projectId: string): Promise<unknown> {
    return this.request("GET", `/v1/private/project-shares/${enc(projectId)}`);
  }

  /** Publish one complete, sanitized snapshot; failures must preserve the active revision. */
  publishProjectShare(
    projectId: string,
    snapshot: unknown,
    visibility?: "restricted" | "unlisted",
    options?: { updateOnly?: boolean },
  ): Promise<unknown> {
    if (options?.updateOnly && visibility !== undefined)
      throw new TypeError("Snapshot updates cannot change project visibility");
    // A distinct endpoint fails closed on older servers that would ignore a new query parameter.
    return this.request(
      "PUT",
      `/v1/private/project-shares/${enc(projectId)}${options?.updateOnly ? "/snapshot" : visibility === "restricted" ? "/restricted" : ""}`,
      { json: snapshot, ...(visibility === "unlisted" ? { query: { visibility } } : {}) },
    );
  }

  disableProjectShare(projectId: string): Promise<unknown> {
    return this.request("DELETE", `/v1/private/project-shares/${enc(projectId)}`);
  }

  /** Read-only snapshot access never forwards the owner's bearer token. */
  getSharedProject(shareId: string): Promise<unknown> {
    return this.request("GET", `/v1/public/project-shares/${enc(shareId)}`, { anonymous: true });
  }

  /** Lightweight anonymous access/revision check for an already open shared viewer. */
  getSharedProjectStatus(shareId: string): Promise<unknown> {
    return this.request("GET", `/v1/public/project-shares/${enc(shareId)}/status`, {
      anonymous: true,
    });
  }
  /** `GET /v1/private/orgs` [listOrgs]: the caller's memberships, personal org included. */
  listOrgs(): Promise<{ orgs: Org[] }> {
    return this.request("GET", "/v1/private/orgs");
  }
  /** `GET /v1/private/orgs/:orgId/destinations` [listDestinations]: built-ins first. */
  listDestinations(orgId: string): Promise<{ destinations: Destination[] }> {
    return this.request("GET", `/v1/private/orgs/${enc(orgId)}/destinations`);
  }
  /** `POST /v1/private/orgs/:orgId/destinations` [createDestination] */
  createDestination(
    orgId: string,
    body: CreateDestinationInput,
  ): Promise<{ destination: Destination }> {
    return this.request("POST", `/v1/private/orgs/${enc(orgId)}/destinations`, { json: body });
  }
  /* ================= Carts ================= */

  private cartPath(orgId: string, cartId?: string): string {
    return `/v1/private/orgs/${enc(orgId)}/carts${cartId !== undefined ? `/${enc(cartId)}` : ""}`;
  }

  /** `GET /v1/private/orgs/:orgId/carts` [listCarts]; `repo` matches any tagged repo (normalized). */
  listCarts(orgId: string, query: ListCartsQuery = {}): Promise<{ carts: CartSummary[] }> {
    return this.request("GET", this.cartPath(orgId), {
      query: { repo: query.repo, projectId: query.projectId },
    });
  }
  /** `POST /v1/private/orgs/:orgId/carts` [createCart] */
  createCart(orgId: string, body: CreateCartInput): Promise<{ cart: Cart }> {
    return this.request("POST", this.cartPath(orgId), { json: body });
  }
  /** `GET /v1/private/orgs/:orgId/carts/:cartId` [getCart] */
  getCart(orgId: string, cartId: string): Promise<{ cart: Cart }> {
    return this.request("GET", this.cartPath(orgId, cartId));
  }
  /** `PATCH /v1/private/orgs/:orgId/carts/:cartId` [updateCart] */
  updateCart(orgId: string, cartId: string, patch: UpdateCartInput): Promise<{ cart: Cart }> {
    return this.request("PATCH", this.cartPath(orgId, cartId), { json: patch });
  }
  /** `POST /v1/private/orgs/:orgId/carts/:cartId/items` [addCartItems] (1..500 items) */
  addCartItems(
    orgId: string,
    cartId: string,
    items: CartItemInput[],
  ): Promise<{ items: CartItem[] }> {
    return this.request("POST", `${this.cartPath(orgId, cartId)}/items`, { json: { items } });
  }
  /** `PUT /v1/private/orgs/:orgId/carts/:cartId/items` [replaceCartItems]: replaces every item (BOM sync). */
  replaceCartItems(
    orgId: string,
    cartId: string,
    items: CartItemInput[],
    source?: string,
  ): Promise<{ cart: Cart }> {
    return this.request("PUT", `${this.cartPath(orgId, cartId)}/items`, {
      json: { items, ...(source !== undefined ? { source } : {}) },
    });
  }
  /** `PATCH /v1/private/orgs/:orgId/carts/:cartId/items/:itemId` [updateCartItem] */
  updateCartItem(
    orgId: string,
    cartId: string,
    itemId: string,
    patch: Partial<CartItemInput>,
  ): Promise<{ item: CartItem }> {
    return this.request("PATCH", `${this.cartPath(orgId, cartId)}/items/${enc(itemId)}`, {
      json: patch,
    });
  }
  /** `DELETE /v1/private/orgs/:orgId/carts/:cartId/items/:itemId` [deleteCartItem] */
  deleteCartItem(orgId: string, cartId: string, itemId: string): Promise<void> {
    return this.request("DELETE", `${this.cartPath(orgId, cartId)}/items/${enc(itemId)}`);
  }
  /* ================= Inventory ================= */

  private inventoryPath(orgId: string, itemId?: string): string {
    return `/v1/private/orgs/${enc(orgId)}/inventory${itemId !== undefined ? `/${enc(itemId)}` : ""}`;
  }

  /** `GET /v1/private/orgs/:orgId/inventory` [listInventory] */
  listInventory(
    orgId: string,
    query: InventoryQuery = {},
  ): Promise<{ items: InventoryItem[]; nextCursor: string | null }> {
    return this.request("GET", this.inventoryPath(orgId), { query: { ...query } });
  }
  /**
   * `POST /v1/private/orgs/:orgId/inventory` [createInventoryItem]. JSON without images;
   * `multipart/form-data` (`item` JSON field + `image` files) with them. `serverAiProcessing: true`
   * is answered with 501 `server_ai_unavailable`: extract fields locally and send them instead.
   */
  createInventoryItem(
    orgId: string,
    input: InventoryItemInput,
    images?: ImageUpload[],
  ): Promise<{ item: InventoryItem }> {
    if (!images || images.length === 0) {
      return this.request("POST", this.inventoryPath(orgId), { json: input });
    }
    const form = new FormData();
    form.append("item", JSON.stringify(input));
    images.forEach((image, i) => {
      form.append(
        "image",
        toBlob(image),
        image.filename ?? `image-${i + 1}.${extensionFor(image.contentType)}`,
      );
    });
    return this.request("POST", this.inventoryPath(orgId), { body: form });
  }
  /** `GET /v1/private/orgs/:orgId/inventory/:itemId` [getInventoryItem] */
  getInventoryItem(orgId: string, itemId: string): Promise<{ item: InventoryItem }> {
    return this.request("GET", this.inventoryPath(orgId, itemId));
  }
  /** `PATCH /v1/private/orgs/:orgId/inventory/:itemId` [updateInventoryItem] */
  updateInventoryItem(
    orgId: string,
    itemId: string,
    patch: Partial<InventoryItemInput>,
  ): Promise<{ item: InventoryItem }> {
    return this.request("PATCH", this.inventoryPath(orgId, itemId), { json: patch });
  }
  /** `POST /v1/private/orgs/:orgId/inventory/:itemId/adjust` [adjustInventory]: atomic; 409 below zero. */
  adjustInventory(
    orgId: string,
    itemId: string,
    delta: number,
    reason?: string,
  ): Promise<{ item: InventoryItem }> {
    return this.request("POST", `${this.inventoryPath(orgId, itemId)}/adjust`, {
      json: { delta, ...(reason !== undefined ? { reason } : {}) },
    });
  }
  /**
   * `POST /v1/private/orgs/:orgId/inventory/:itemId/images` [uploadInventoryImage] (multipart `image`).
   * `source` (e.g. `web`) and `sourceUrl` (the page it came from) are stored on the image.
   */
  uploadInventoryImage(
    orgId: string,
    itemId: string,
    image: ImageUpload,
    options: UploadImageOptions = {},
  ): Promise<{ image: InventoryImage }> {
    const form = new FormData();
    form.append(
      "image",
      toBlob(image),
      image.filename ?? `image.${extensionFor(image.contentType)}`,
    );
    if (options.source !== undefined) form.append("source", options.source);
    if (options.sourceUrl !== undefined) form.append("sourceUrl", options.sourceUrl);
    return this.request("POST", `${this.inventoryPath(orgId, itemId)}/images`, { body: form });
  }
  postTelemetryEvents(
    events: TelemetryEvent[],
    options: { signal?: AbortSignal } = {},
  ): Promise<TelemetryEventsResponse> {
    return this.request("POST", "/v1/telemetry/events", {
      anonymous: true,
      json: { events },
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }
}
async function parseBody(res: Response): Promise<unknown> {
  if (res.status === 204 || res.status === 205) return undefined;
  const text = await res.text();
  if (!text) return undefined;
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("json")) return JSON.parse(text);
  return text;
}
