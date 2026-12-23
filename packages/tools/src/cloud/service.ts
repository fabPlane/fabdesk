/**
 * fabplane.com carts and inventory for fabdesk: resolves the active org (Settings.cloudOrgId, else
 * the personal org) and a project's shopping list — the org cart whose `projectId` is the fabdesk
 * project id, created on first use. Shared by fabdesk-core's HTTP routes and the `shopping` tools.
 */
import { join } from "node:path";
import {
  DEFAULT_FAB_DESTINATION,
  NetlistFile,
  ProjectPartsFile,
  cartDashboardUrl,
  dashboardUrlFor,
  emptyProjectParts,
  type BomSyncSummary,
  type Cart,
  type CartItem,
  type CartItemInput,
  type CartItemPatch,
  type CloudStatus,
  type CreateDestinationInput,
  type Destination,
  type InventoryItem,
  type InventoryItemInput,
  type InventoryQuery,
  type Org,
  type ShoppingListResponse,
  type ProjectBomSnapshot,
  type BomSyncOptions,
} from "@fabdesk/protocol";
import { PROJECT_FILES, readJsonIfPresent, readJsonOrNull } from "../fs";
import { ToolError } from "../registry";
import {
  CloudSignedOutError,
  CloudUnavailableError,
  cloudToolError,
  type CloudApi,
  type CloudApiFactory,
  type CloudImageUpload,
} from "./api";
import { BOM_SOURCE, shoppingLinesFromProjectBom, mergeBomItems } from "./bom";
import { assertProjectBomInputs } from "../project-bom";
import { gitRemotes } from "./git";

/** What the service needs to know about a project. `ProjectHandle` satisfies it. */
export type CloudProject = { id: string; name: string; dir: string };

export type CloudServiceOptions = {
  apiOrigin: string;
  /** fabplane bearer (device or personal token); null while signed out. */
  token: () => string | null;
  /** Current `Settings.cloudOrgId`. */
  orgSetting: () => string | null | undefined;
  /** Null when this build has no fabplane client. */
  api: CloudApiFactory | null;
  /** How long the resolved org list is reused. */
  orgTtlMs?: number;
};

export class CloudService {
  private clientMemo: { token: string; api: CloudApi } | null = null;
  private orgMemo: { token: string; at: number; orgs: Org[] } | null = null;

  constructor(private readonly opts: CloudServiceOptions) {}

  get apiOrigin(): string { return new URL(this.opts.apiOrigin).origin; }

  get dashboardUrl(): string {
    return dashboardUrlFor(this.opts.apiOrigin);
  }

  get available(): boolean {
    return this.opts.api !== null;
  }

  signedIn(): boolean {
    return !!this.opts.token();
  }

  /** The API client for the current token. Throws while signed out or when unavailable. */
  client(): CloudApi {
    if (!this.opts.api) throw new CloudUnavailableError();
    const token = this.opts.token();
    if (!token) throw new CloudSignedOutError();
    if (this.clientMemo?.token !== token)
      this.clientMemo = { token, api: this.opts.api({ origin: this.opts.apiOrigin, token }) };
    return this.clientMemo.api;
  }

  /** Runs `fn` against the API. fabplane errors propagate unchanged (`FabplaneApiError`). */
  private call<T>(fn: (api: CloudApi) => Promise<T>): Promise<T> {
    return fn(this.client());
  }

  /** Visitor reads are anonymous, including when the desktop is signed out. */
  publicClient(): CloudApi {
    if (!this.opts.api) throw new CloudUnavailableError();
    return this.opts.api({ origin: this.opts.apiOrigin, token: "" });
  }

  async orgs(fresh = false): Promise<Org[]> {
    const token = this.opts.token();
    const ttl = this.opts.orgTtlMs ?? 60_000;
    if (
      !fresh &&
      token &&
      this.orgMemo?.token === token &&
      Date.now() - this.orgMemo.at < ttl
    )
      return this.orgMemo.orgs;
    const { orgs } = await this.call((api) => api.listOrgs());
    if (token) this.orgMemo = { token, at: Date.now(), orgs };
    return orgs;
  }

  /** Only default to the personal org when no organization was selected. */
  async activeOrgId(): Promise<string> {
    const orgs = await this.orgs();
    const wanted = this.opts.orgSetting();
    if (wanted) {
      if (orgs.some((org) => org.id === wanted)) return wanted;
      throw new ToolError("Selected organization is unavailable. Choose an organization in Settings before continuing.", "precondition");
    }
    const chosen = orgs.find((org) => org.personal);
    if (!chosen) throw new ToolError("Choose an organization in Settings before continuing", "precondition");
    return chosen.id;
  }

  async status(): Promise<CloudStatus> {
    const base = { available: this.available, dashboardUrl: this.dashboardUrl };
    if (!this.available || !this.signedIn())
      return { ...base, signedIn: false, orgs: [], activeOrgId: null };
    let orgs: Org[] = [];
    try {
      orgs = await this.orgs(true);
      return { ...base, signedIn: true, orgs, activeOrgId: await this.activeOrgId() };
    } catch (e) {
      const err = cloudToolError(e);
      return {
        ...base,
        signedIn: true,
        orgs,
        activeOrgId: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /* ---------- shopping lists ---------- */

  private async findCart(orgId: string, project: CloudProject): Promise<Cart | null> {
    const { carts } = await this.call((api) => api.listCarts(orgId, { projectId: project.id }));
    const summary = carts.find((c) => c.projectId === project.id);
    if (!summary) return null;
    return (await this.call((api) => api.getCart(orgId, summary.id))).cart;
  }

  private cartUrl(cart: Cart | null): string | null {
    return cart ? cartDashboardUrl(this.dashboardUrl, cart.id) : null;
  }

  async shoppingList(project: CloudProject): Promise<ShoppingListResponse> {
    const orgId = await this.activeOrgId();
    const cart = await this.findCart(orgId, project);
    return { orgId, cart, cartUrl: this.cartUrl(cart) };
  }

  /** The project's cart, created (named after the project, tagged with its git remotes) if missing. */
  async ensureShoppingList(
    project: CloudProject,
  ): Promise<ShoppingListResponse & { cart: Cart; created: boolean }> {
    const orgId = await this.activeOrgId();
    const existing = await this.findCart(orgId, project);
    if (existing) return { orgId, cart: existing, cartUrl: this.cartUrl(existing), created: false };
    const repos = (await gitRemotes(project.dir)).slice(0, 20);
    const { cart } = await this.call((api) =>
      api.createCart(orgId, {
        name: project.name.slice(0, 120) || project.id,
        projectId: project.id,
        ...(repos.length ? { repos } : {}),
      }),
    );
    return { orgId, cart, cartUrl: this.cartUrl(cart), created: true };
  }

  private async requireCart(project: CloudProject): Promise<{ orgId: string; cart: Cart }> {
    const orgId = await this.activeOrgId();
    const cart = await this.findCart(orgId, project);
    if (!cart)
      throw new ToolError(
        `project "${project.name}" has no shopping list yet; add items or sync the BOM to create one`,
        "not_found",
      );
    return { orgId, cart };
  }

  async addItems(
    project: CloudProject,
    items: CartItemInput[],
  ): Promise<{ cart: Cart; added: CartItem[]; cartUrl: string }> {
    const { orgId, cart } = await this.ensureShoppingList(project);
    const { items: added } = await this.call((api) => api.addCartItems(orgId, cart.id, items));
    const fresh = (await this.call((api) => api.getCart(orgId, cart.id))).cart;
    return { cart: fresh, added, cartUrl: cartDashboardUrl(this.dashboardUrl, fresh.id) };
  }

  async updateItem(project: CloudProject, itemId: string, patch: CartItemPatch): Promise<CartItem> {
    const { orgId, cart } = await this.requireCart(project);
    return (await this.call((api) => api.updateCartItem(orgId, cart.id, itemId, patch))).item;
  }

  async removeItem(project: CloudProject, itemId: string): Promise<void> {
    const { orgId, cart } = await this.requireCart(project);
    await this.call((api) => api.deleteCartItem(orgId, cart.id, itemId));
  }

  /** Sync the same captured BOM as the Parts UI; partial coverage cannot erase unmatched items. */
  async syncBom(
    project: CloudProject,
    snapshot: ProjectBomSnapshot,
    options: BomSyncOptions = { allowPartial: false },
  ): Promise<{ cart: Cart; summary: BomSyncSummary; cartUrl: string }> {
    this.client(); // Preserve sign-in errors before evaluating a potentially partial BOM.
    if (snapshot.projectId !== project.id || snapshot.contract !== "fabplane.project-bom.v1") throw new ToolError("BOM snapshot does not belong to this project.", "precondition");
    if ((snapshot.variant ?? null) !== (options.variant ?? null))
      throw new ToolError("BOM variant changed. Review the selected variant before syncing.", "precondition");
    if (snapshot.coverage.some(source => source.status === "pcb-inventory"))
      throw new ToolError("PCB inventory cannot be synced to a shopping cart.", "precondition");
    if (options.expectedRevision && snapshot.revision !== options.expectedRevision) throw new ToolError("BOM inputs changed; refresh and review before syncing.", "precondition");
    if (!snapshot.complete && !options.allowPartial) throw new ToolError("BOM coverage is incomplete or netlist-only. Review the Parts BOM and explicitly allow a partial sync.", "precondition");
    if (!snapshot.lines.length) throw new ToolError("No included parts are listed. Add design sources or project hardware first.", "precondition");
    await assertProjectBomInputs(project.dir, snapshot);
    const { orgId, cart } = await this.ensureShoppingList(project);
    const fab = cart.fabDestinationId || DEFAULT_FAB_DESTINATION;
    const fresh = shoppingLinesFromProjectBom(snapshot.lines, fab);
    const { items, summary } = mergeBomItems(fresh, cart.items, {
      projectName: project.name,
      fabDestinationId: fab,
      addPcb: snapshot.manifestSha256 === null,
      keepUnmatched: !snapshot.complete,
    });
    await assertProjectBomInputs(project.dir, snapshot);
    const next = (await this.call((api) => api.replaceCartItems(orgId, cart.id, items, BOM_SOURCE)))
      .cart;
    return { cart: next, summary, cartUrl: cartDashboardUrl(this.dashboardUrl, next.id) };
  }

  /* ---------- destinations ---------- */

  async destinations(): Promise<Destination[]> {
    const orgId = await this.activeOrgId();
    return (await this.call((api) => api.listDestinations(orgId))).destinations;
  }

  async addDestination(input: CreateDestinationInput): Promise<Destination> {
    const orgId = await this.activeOrgId();
    return (await this.call((api) => api.createDestination(orgId, input))).destination;
  }

  /* ---------- inventory ---------- */

  async searchInventory(
    query: InventoryQuery = {},
  ): Promise<{ items: InventoryItem[]; nextCursor: string | null }> {
    const orgId = await this.activeOrgId();
    return this.call((api) => api.listInventory(orgId, query));
  }

  /** Never asks the server to run AI: semi-structured fields come from the local agent. */
  async addInventoryItem(
    input: InventoryItemInput,
    images?: CloudImageUpload[],
  ): Promise<InventoryItem> {
    const orgId = await this.activeOrgId();
    const { serverAiProcessing: _ignored, ...rest } = input;
    const body: InventoryItemInput = { source: "fabdesk", ...rest };
    return (
      await this.call((api) =>
        images?.length ? api.createInventoryItem(orgId, body, images) : api.createInventoryItem(orgId, body),
      )
    ).item;
  }

  async adjustInventory(itemId: string, delta: number, reason?: string): Promise<InventoryItem> {
    const orgId = await this.activeOrgId();
    return (
      await this.call((api) =>
        reason ? api.adjustInventory(orgId, itemId, delta, reason) : api.adjustInventory(orgId, itemId, delta),
      )
    ).item;
  }
}

export async function readNetlist(project: CloudProject): Promise<NetlistFile> {
  const file = await readNetlistOrNull(project);
  if (file === null)
    throw new ToolError(
      `${PROJECT_FILES.netlistJson} not found in project "${project.name}"; build the circuit first`,
      "precondition",
    );
  return file;
}

export async function readNetlistOrNull(project: CloudProject): Promise<NetlistFile | null> {
  const raw = await readJsonOrNull<unknown>(join(project.dir, PROJECT_FILES.netlistJson));
  if (raw === null) return null;
  const parsed = NetlistFile.safeParse(raw);
  if (!parsed.success)
    throw new ToolError(`${PROJECT_FILES.netlistJson} is not a valid netlist`, "precondition");
  return parsed.data;
}

export async function readProjectParts(project: CloudProject): Promise<ProjectPartsFile> {
  let raw: unknown;
  try {
    raw = await readJsonIfPresent<unknown>(join(project.dir, PROJECT_FILES.projectParts));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new ToolError(`${PROJECT_FILES.projectParts} is not valid JSON: ${msg}`, "precondition");
  }
  if (raw === null) return emptyProjectParts();
  const parsed = ProjectPartsFile.safeParse(raw);
  if (!parsed.success)
    throw new ToolError(`${PROJECT_FILES.projectParts} is not valid`, "precondition");
  return parsed.data;
}
