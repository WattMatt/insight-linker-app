import { describe, it, expect } from "vitest";
import { makeTokenKit } from "../../../mcp-fortress/src/core.mjs";
import { Store } from "../../../mcp-fortress/src/store.mjs";
import { createFortressTools, parseSitesFilter } from "./fortressTools";

// In-memory stand-in for the PostgREST builder, as in portalTools.test.ts, plus `not ... is null`.
type Row = Record<string, any>;
function fakeSb(tables: Record<string, Row[]>) {
  const q = (name: string) => {
    let rows = [...(tables[name] ?? [])];
    const b: any = {
      select: () => b,
      eq: (k: string, v: unknown) => { rows = rows.filter((r) => r[k] === v); return b; },
      in: (k: string, vs: unknown[]) => { rows = rows.filter((r) => vs.includes(r[k])); return b; },
      is: (k: string, v: unknown) => { rows = rows.filter((r) => (r[k] ?? null) === v); return b; },
      not: (k: string, op: string, v: unknown) => { if (op === "is" && v === null) rows = rows.filter((r) => (r[k] ?? null) !== null); return b; },
      order: () => b,
      range: (f: number, t: number) => Promise.resolve({ data: rows.slice(f, t + 1), error: null }),
      maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
      then: (res: any, rej: any) => Promise.resolve({ data: rows, error: null }).then(res, rej),
    };
    return b;
  };
  return { from: q } as any;
}

const FORTRESS = "c0000000-0000-4000-8000-000000000000";
const OTHER = "c1000000-0000-4000-8000-000000000000";
const SITE_F = "51000000-0000-4000-8000-000000000000";
const SITE_M = "52000000-0000-4000-8000-000000000000";
const SITE_M2 = "53000000-0000-4000-8000-000000000000";
const BOARD = "b1000000-0000-4000-8000-000000000000";
const SHOP = "b2000000-0000-4000-8000-000000000000";
const GONE = "b3000000-0000-4000-8000-000000000000";

function setup() {
  const tables: Record<string, Row[]> = {
    clients: [{ id: FORTRESS, name: "Fortress_Fund", company_name: null }, { id: OTHER, name: "Acme_Group", company_name: "Acme Group" }],
    sites: [
      { id: SITE_F, name: "Evaton Mall", address: "Evaton", client_id: FORTRESS },
      { id: SITE_M, name: " Example Mall ", address: "Example Town", client_id: OTHER, site_type: "Mall", supply_authority: "Example Municipality", nominated_max_demand: null },
      { id: SITE_M2, name: "Second Mall", address: null, client_id: OTHER },
    ],
    subsections: [
      { id: BOARD, site_id: SITE_M, name: "MB 3.1", tenant_name: null, shop_number: null, category: null, meter_serial_number: null, ct_ratio: null, metering_status: null, deleted_at: null, updated_at: "2026-03-23T10:00:00Z" },
      { id: SHOP, site_id: SITE_M, name: "SHOP 61", tenant_name: "Tenant A", shop_number: "61", category: null, meter_serial_number: " 10000001 ", ct_ratio: "200/5", metering_status: null, deleted_at: null, updated_at: "2026-03-24T10:00:00Z" },
      { id: GONE, site_id: SITE_M, name: "OLD SHOP", meter_serial_number: "11111111", deleted_at: "2026-02-01T00:00:00Z" },
    ],
    inspections: [
      { id: "i1", site_id: SITE_M, title: "MB 3.1 inspection", subsection_id: BOARD, inspection_date: "2026-03-23", status: "completed", inspector_name: "Inspector", deleted_at: null, updated_at: "2026-03-25T10:00:00Z",
        json_data: { tenants: [
          { id: "t1", shopName: "Tenant B", shopNumber: "83", meterSerialNumber: 10000002, ctSizeAndRatio: "400/5", breakerSize: "400A", meterImage: "https://example.test/m.jpg" },
          { id: "t2", shopName: "Spare", shopNumber: "", meterSerialNumber: "NOT MARKED", ctSizeAndRatio: "", breakerSize: "" },
          { id: "t3", shopName: "Tenant A", shopNumber: "61", meterSerialNumber: "Meter 10000001" },
          null,
        ] } },
      { id: "i2", site_id: SITE_M, title: "Deleted inspection", subsection_id: BOARD, deleted_at: "2026-03-01T00:00:00Z", json_data: { tenants: [{ meterSerialNumber: "22222222" }] } },
      { id: "i3", site_id: SITE_M, title: "No form data", subsection_id: BOARD, deleted_at: null, json_data: null },
      { id: "i4", site_id: SITE_F, title: "Fortress inspection", subsection_id: null, deleted_at: null, json_data: { tenants: [{ meterSerialNumber: "33333333" }] } },
    ],
    site_assets: [
      { id: "a1", site_id: SITE_M, asset_category: "electrical_meter", premises_id: "61", trade_as: "Tenant A", tag: null, meter_serial_number: "10000001", old_meter_serial_number: "10000003", meter_type: "3ph", ct_ratio: "200/5", breaker_size: "200A", comments: null, updated_at: "2026-03-20T10:00:00Z" },
      { id: "a2", site_id: SITE_M, asset_category: "water_meter", premises_id: "61", meter_serial_number: "W-1" },
    ],
    site_documents: [{ id: "d1", site_id: SITE_M, category: "Site Summary Reports", file_name: "summary.pdf", file_size: 10, created_at: "2026-03-26T10:00:00Z" }],
    subsection_documents: [],
  };
  const sb = fakeSb(tables);
  const store = new Store(sb, { id: FORTRESS, name: "Fortress_Fund" }, { id: "u1", email: "staff@wmeng.co.za" }, "test");
  const tools = createFortressTools(sb, store, { tokens: makeTokenKit("test"), consumeToken: async () => true, isAdmin: true });
  return { store, tools };
}

describe("parseSitesFilter", () => {
  it("keeps a plain filter as a Fortress site-name filter", () => {
    expect(parseSitesFilter(undefined)).toEqual({ kind: "fortress", filter: undefined });
    expect(parseSitesFilter("  ")).toEqual({ kind: "fortress", filter: undefined });
    expect(parseSitesFilter(" Mayville ")).toEqual({ kind: "fortress", filter: "Mayville" });
    expect(parseSitesFilter("clients")).toEqual({ kind: "fortress", filter: "clients" });
  });
  it("reads the client: forms", () => {
    expect(parseSitesFilter("client:")).toEqual({ kind: "clients" });
    expect(parseSitesFilter("Clients: *")).toEqual({ kind: "clients" });
    expect(parseSitesFilter("client: Acme Group ")).toEqual({ kind: "client", client: "Acme Group" });
    expect(parseSitesFilter(`client:${OTHER}`)).toEqual({ kind: "client", client: OTHER });
  });
});

describe("store site checks", () => {
  it("readableSite returns a site of any client; fortressSite still refuses another client's site", async () => {
    const { store } = setup();
    expect((await store.readableSite(SITE_M)).client_id).toBe(OTHER);
    expect((await store.readableSite(SITE_F)).client_id).toBe(FORTRESS);
    await expect(store.fortressSite(SITE_M)).rejects.toThrow(/not a Fortress_Fund site/);
    await expect(store.readableSite("00000000-0000-4000-8000-000000000000")).rejects.toThrow(/not found/);
  });
});

describe("cross-client read tools", () => {
  it("list_clients counts sites and marks other clients read-only", async () => {
    const { tools } = setup();
    const r = await tools.list_clients();
    expect(r.clients).toEqual([
      { id: FORTRESS, name: "Fortress_Fund", company_name: null, sites: 1, access: "all tools" },
      { id: OTHER, name: "Acme_Group", company_name: "Acme Group", sites: 2, access: "read-only" },
    ]);
  });

  it("list_client_sites finds a client by a loosely written name and filters by site name", async () => {
    const { tools } = setup();
    const r = await tools.list_client_sites({ client: "acme group" });
    expect(r.clients).toEqual([{ id: OTHER, name: "Acme_Group", access: "read-only" }]);
    expect(r.sites.map((s) => s.name)).toEqual(["Example Mall", "Second Mall"]);
    const first = r.sites.find((s) => s.id === SITE_M)!;
    // Live shops only (2 of 3), one with a meter number; live inspections only (i1, i3).
    expect(first).toMatchObject({ client: "Acme_Group", shops: 2, shops_with_meter_number: 1, inspections: 2, supply_authority: "Example Municipality" });
    expect((await tools.list_client_sites({ client: OTHER, filter: "example" })).sites.map((s) => s.id)).toEqual([SITE_M]);
    await expect(tools.list_client_sites({ client: "nobody" })).rejects.toThrow(/no client matches "nobody".*Fortress_Fund, Acme_Group/);
    await expect(tools.list_client_sites({ client: " " })).rejects.toThrow(/client: give a client name/);
  });

  it("get_site_meters lists shop, inspection and register meters of another client's site", async () => {
    const { tools } = setup();
    const r = await tools.get_site_meters({ site_id: SITE_M });
    expect(r.site).toMatchObject({ id: SITE_M, name: "Example Mall", address: "Example Town", client: { id: OTHER, name: "Acme_Group" }, supply_authority: "Example Municipality" });
    expect(r.read_only).toBe(true);
    expect(r.counts).toEqual({
      shops: 2, shops_with_meter_number: 1, inspections_with_data: 1, inspection_meter_rows: 3, inspection_meter_rows_with_number: 2,
      register_meters: 1, register_rows_other_categories: 1, distinct_meter_numbers: 3,
    });
    expect(r.shops.find((s) => s.subsection_id === SHOP)).toMatchObject({ name: "SHOP 61", tenant: "Tenant A", shop_number: "61", meter_serial_number: "10000001", ct_ratio: "200/5" });
    expect(r.shops.some((s) => s.subsection_id === GONE)).toBe(false);
    expect(r.inspection_meters).toEqual([
      { inspection_id: "i1", inspection: "MB 3.1 inspection", inspection_date: "2026-03-23", inspector: "Inspector", board: "MB 3.1", shop_name: "Tenant B", shop_number: "83",
        meter_serial_number: "10000002", usable_serial: true, ct_size_and_ratio: "400/5", breaker_size: "400A", has_meter_photo: true },
      { inspection_id: "i1", inspection: "MB 3.1 inspection", inspection_date: "2026-03-23", inspector: "Inspector", board: "MB 3.1", shop_name: "Spare", shop_number: null,
        meter_serial_number: "NOT MARKED", usable_serial: false, ct_size_and_ratio: null, breaker_size: null, has_meter_photo: false },
      { inspection_id: "i1", inspection: "MB 3.1 inspection", inspection_date: "2026-03-23", inspector: "Inspector", board: "MB 3.1", shop_name: "Tenant A", shop_number: "61",
        meter_serial_number: "Meter 10000001", usable_serial: true, ct_size_and_ratio: null, breaker_size: null, has_meter_photo: false },
    ]);
    expect(r.asset_register).toEqual([{ premises_id: "61", trade_as: "Tenant A", tag: null, meter_serial_number: "10000001", old_meter_serial_number: "10000003", meter_type: "3ph", ct_ratio: "200/5", breaker_size: "200A", comments: null }]);
    expect(r.distinct_meter_numbers).toEqual([
      { serial: "10000001", recorded_in: ["inspection", "register", "shop"] },
      { serial: "10000002", recorded_in: ["inspection"] },
      { serial: "10000003", recorded_in: ["register_old"] },
    ]);
    expect(r.data_as_of.latest_update).toBe("2026-03-25T10:00:00Z");
  });

  it("get_site_meters also works on a Fortress site and is not marked read-only there", async () => {
    const { tools } = setup();
    const r = await tools.get_site_meters({ site_id: SITE_F });
    expect(r.read_only).toBe(false);
    expect(r.distinct_meter_numbers).toEqual([{ serial: "33333333", recorded_in: ["inspection"] }]);
  });

  it("list_site_reports reads another client's site; the write tools still refuse it", async () => {
    const { tools } = setup();
    const r = await tools.list_site_reports({ site_id: SITE_M });
    expect(r.reports).toEqual([{ file_id: "site_documents:d1", kind: "site-summary", category: "Site Summary Reports", file_name: "summary.pdf", bytes: 10, created_at: "2026-03-26T10:00:00Z" }]);
    await expect(tools.set_coc_required({ site_id: SITE_M })).rejects.toThrow(/not a Fortress_Fund site/);
    await expect(tools.create_subsections({ site_id: SITE_M, subsections: [{ name: "X" }] })).rejects.toThrow(/not a Fortress_Fund site/);
    await expect(tools.delete_subsections({ site_id: SITE_M, subsections: [{ id: SHOP, note: "x" }] })).rejects.toThrow(/not a Fortress_Fund site/);
    await expect(tools.get_site_kpis({ site_id: SITE_M })).rejects.toThrow(/not a Fortress_Fund site/);
  });
});
