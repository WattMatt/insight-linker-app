// The remote server's additional Fortress tools (the seven stdio tools live in mcp-fortress/src).
// Every query runs on `sb`, a client acting as the calling staff user (RLS applies), and every
// site-scoped tool first proves the site belongs to the Fortress client via store.fortressSite().
// The exceptions are read-only and go through store.readableSite(): list_clients, list_client_sites,
// get_site_meters, list_site_reports and get_report work on any site the caller can see under RLS.
// No tool writes to a site of another client.
import type { SupabaseClient } from "@supabase/supabase-js";
import { extractText, getDocumentProxy } from "unpdf";
import { canonical, isJune2026, sha256 } from "../../../mcp-fortress/src/core.mjs";
import type { Store } from "../../../mcp-fortress/src/store.mjs";
import {
  buildComparisonResults, buildInspectionMeterMatches, buildInspectionMeterRows, findUnregisteredMeters, meterKey, summarizeResults,
  type AssetForComparison, type InspectionRecord, type SiteShop,
} from "@/lib/assetVerification";
import { buildCocReportModel, verdictKind } from "@/lib/siteCoc/cocReportModel";
import { buildSiteCocModel, loadSiteCocData } from "@/lib/siteCoc/siteCocData";
import { judgementRules, type RuleResult } from "@/lib/siteCoc/judgementRules";
import { planCertLinks, type LinkDecision } from "@/lib/siteCoc/linkCerts";
import { storagePathFromUrl } from "@/lib/documents/paths";
import { generateInitialPassword } from "@/lib/auth/initialInvite";
import { isSnagOpen } from "@/lib/subsectionStatus";
import { poolDetection, poolObjectPath } from "@/lib/coc/poolUpload";
import { planPoolAssignment } from "@/lib/siteCoc/assignmentEngine";
import { assignPoolFile } from "@/lib/coc/assignPoolFile";
import { certDigits, toProposedRow, type ProposedRow, type SourceDoc } from "@/lib/siteCoc/reverification";
import { createHash } from "node:crypto";

type Row = Record<string, any>;
const must = <T>({ data, error }: { data: T | null; error: { message: string } | null }, what: string): T => {
  if (error) throw new Error(`${what}: ${error.message}`);
  return data as T;
};

/** Page through a query so a >1000-row result is never silently truncated. */
async function all(make: (from: number, to: number) => PromiseLike<{ data: Row[] | null; error: { message: string } | null }>, what: string): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; ; from += 1000) {
    const page = must(await make(from, from + 999), what) ?? [];
    out.push(...page);
    if (page.length < 1000) return out;
  }
}

const chunks = <T>(xs: T[], n = 200) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/** Rule results a reviewer may set on a signed-off row (judgement vocabulary, as stored in `rules`). */
export const CORRECTION_RES: ReadonlySet<string> = new Set(["PASS", "FAIL", "CV", "N/A", "ASSERTED", "FLAG"]);

export interface Correction { id: string; rules: Record<string, string>; verdict?: string; reasons: string; note: string }

/** corrections: an array, or a JSON string of one (the claude.ai client sends every param as a string
 *  when it works from a cached schema). Each item: {id, rules:{code:res}, verdict?, reasons, note}. */
export function parseCorrections(input: unknown): Correction[] {
  let v = input;
  if (typeof v === "string") {
    const s = v.trim();
    if (!s) return [];
    try { v = JSON.parse(s); } catch { throw new Error("corrections: not valid JSON"); }
  }
  if (!Array.isArray(v)) throw new Error("corrections: expected an array of {id, rules, verdict, reasons, note}");
  return v.map((c: Row, i: number) => {
    if (!c || typeof c !== "object") throw new Error(`corrections[${i}]: not an object`);
    const id = String(c.id ?? "").trim();
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error(`corrections[${i}]: id must be a certificate row uuid`);
    const rules: Record<string, string> = {};
    for (const [k, val] of Object.entries((c.rules ?? {}) as Record<string, unknown>)) rules[String(k).toUpperCase().trim()] = String(val ?? "").toUpperCase().trim();
    const reasons = String(c.reasons ?? "").trim();
    const note = String(c.note ?? "").trim();
    if (!note) throw new Error(`corrections[${i}] (${id}): a note saying what the scan shows is required`);
    if (!Object.keys(rules).length && c.verdict == null && !reasons) throw new Error(`corrections[${i}] (${id}): nothing to change`);
    const verdict = c.verdict == null ? undefined : String(c.verdict).toUpperCase().trim();
    if (verdict !== undefined && !["PASS", "FAIL", "REVIEW"].includes(verdict)) throw new Error(`corrections[${i}] (${id}): verdict must be PASS, FAIL or REVIEW`);
    return { id, rules, verdict, reasons, note };
  });
}

export interface Assignment { id: string; subsection_id: string; note: string }

/** assign: an array, or a JSON string of one. Each item: {id (certificate row), subsection_id, note (why: e.g. the
 *  tenant-schedule premises and tenant the certificate names)}. */
export function parseAssignments(input: unknown): Assignment[] {
  let v = input;
  if (v == null) return [];
  if (typeof v === "string") {
    const s = v.trim();
    if (!s) return [];
    try { v = JSON.parse(s); } catch { throw new Error("assign: not valid JSON"); }
  }
  if (!Array.isArray(v)) throw new Error("assign: expected an array of {id, subsection_id, note}");
  const seen = new Set<string>();
  return v.map((a: Row, i: number) => {
    if (!a || typeof a !== "object") throw new Error(`assign[${i}]: not an object`);
    const id = String(a.id ?? "").trim();
    const subsection_id = String(a.subsection_id ?? "").trim();
    const note = String(a.note ?? "").trim();
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error(`assign[${i}]: id must be a certificate row uuid`);
    if (!/^[0-9a-f-]{36}$/i.test(subsection_id)) throw new Error(`assign[${i}] (${id}): subsection_id must be a uuid`);
    if (!note) throw new Error(`assign[${i}] (${id}): a note saying why this certificate belongs to this shop is required`);
    if (seen.has(id)) throw new Error(`assign[${i}]: certificate row ${id} is assigned twice`);
    seen.add(id);
    return { id, subsection_id, note };
  });
}

export interface RowNote { id: string; note: string }

/** rows: an array (or JSON string) of {id, note}; every id a uuid, every note non-empty, no id twice. */
export function parseRowNotes(input: unknown, what: string): RowNote[] {
  let v = input;
  if (v == null) return [];
  if (typeof v === "string") {
    const s = v.trim();
    if (!s) return [];
    try { v = JSON.parse(s); } catch { throw new Error(`${what}: not valid JSON`); }
  }
  if (!Array.isArray(v)) throw new Error(`${what}: expected an array of {id, note}`);
  const seen = new Set<string>();
  return v.map((a: Row, i: number) => {
    const id = String(a?.id ?? "").trim();
    const note = String(a?.note ?? "").trim();
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error(`${what}[${i}]: id must be a uuid`);
    if (!note) throw new Error(`${what}[${i}] (${id}): a note saying why is required`);
    if (seen.has(id)) throw new Error(`${what}[${i}]: ${id} is listed twice`);
    seen.add(id);
    return { id, note };
  });
}

export interface NewSubsection { name: string; tenant_name: string | null; shop_number: string | null; meter_serial_number: string | null }

/** subsections: an array, or a JSON string of one. Each item: {name, tenant_name?, shop_number?, meter_serial_number?}. */
export function parseNewSubsections(input: unknown): NewSubsection[] {
  let v = input;
  if (typeof v === "string") {
    const s = v.trim();
    if (!s) return [];
    try { v = JSON.parse(s); } catch { throw new Error("subsections: not valid JSON"); }
  }
  if (!Array.isArray(v)) throw new Error("subsections: expected an array of {name, tenant_name, shop_number, meter_serial_number}");
  const seen = new Set<string>();
  const opt = (x: unknown) => { const t = String(x ?? "").trim(); return t ? t : null; };
  return v.map((a: Row, i: number) => {
    if (!a || typeof a !== "object") throw new Error(`subsections[${i}]: not an object`);
    const name = String(a.name ?? "").trim();
    if (!name) throw new Error(`subsections[${i}]: a name is required`);
    const key = name.toUpperCase();
    if (seen.has(key)) throw new Error(`subsections[${i}]: ${name} is listed twice`);
    seen.add(key);
    return { name, tenant_name: opt(a.tenant_name), shop_number: opt(a.shop_number), meter_serial_number: opt(a.meter_serial_number) };
  });
}

/**
 * list_sites `filter`, as a connected client with a cached tool list can still reach the cross-client
 * read tools: "client:" (or "client:*") lists the clients, "client:<name or id>" lists that client's
 * sites, anything else is a Fortress site-name filter as before.
 */
export type SitesFilter = { kind: "fortress"; filter?: string } | { kind: "clients" } | { kind: "client"; client: string };
export function parseSitesFilter(filter: unknown): SitesFilter {
  const f = typeof filter === "string" ? filter.trim() : "";
  const m = /^clients?\s*:(.*)$/is.exec(f);
  if (!m) return { kind: "fortress", filter: f || undefined };
  const rest = m[1].trim();
  return !rest || rest === "*" ? { kind: "clients" } : { kind: "client", client: rest };
}

/** Case, spacing, "_" and "-" do not matter when a client or site is named: "acme group" finds Acme_Group. */
const loose = (v: unknown) => String(v ?? "").toLowerCase().replace(/[\s_-]+/g, " ").trim();
const text = (v: unknown): string | null => {
  const t = v == null ? "" : String(v).trim();
  return t || null;
};

export const REPORT_CATEGORIES: Record<string, string> = {
  "Site Summary Reports": "site-summary",
  "Asset Verification Reports": "asset-verification",
  "Site COC Reports": "site-coc",
  "Marking Checklists": "fortress-checklist",
  "COC Validation Reports": "coc-validation",
  "Floor Plan Reports": "floor-plan",
  "Site Drawing Reports": "site-drawing",
  "Generated Reports": "other",
};

const cls = (v: unknown) => {
  const u = String(v ?? "").trim().toUpperCase();
  return u.startsWith("PASS") ? "pass" : u.startsWith("FAIL") ? "fail" : u.startsWith("REVIEW") ? "review" : u ? "other" : "";
};

/** Shop counts over COC-required shops, from the Site COC Report model itself. */
function cocCounts(model: ReturnType<typeof buildCocReportModel>) {
  const c = { coc_required: model.summary.required, on_file: { pass: 0, fail: 0, review: 0 }, no_coc: 0, awaiting_sign_off: model.summary.awaitingSignOff };
  for (const t of model.tenants) {
    if (t.noCoc) { c.no_coc++; continue; }
    const k = t.coverage.verdictKind;
    if (k === "pass") c.on_file.pass++;
    else if (k === "fail") c.on_file.fail++;
    else c.on_file.review++;
  }
  return c;
}

/** Auth facts per user id (service-role read; only for ids already found on the Fortress client). */
export type AuthFacts = { last_sign_in_at: string | null; email_confirmed_at: string | null; invited_at: string | null; created_at: string | null };

export type PortalOpts = {
  /** Public origin of this deployment, used to build portal links. */
  origin: string;
  /** Auth facts for the given user ids. */
  authFacts: (ids: string[]) => Promise<Map<string, AuthFacts>>;
  /** Calls the app's invite-user edge function as the calling user (Admin-gated there too). */
  inviteUser: (body: Record<string, unknown>) => Promise<{ ok: boolean; status: number; body: unknown }>;
};

const normEmail = (e: unknown) => String(e ?? "").trim().toLowerCase();
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Portal status of one user, from auth facts. */
export function portalStatus(a: AuthFacts | undefined): "active" | "invited_never_signed_in" | "no_auth_record" {
  if (!a) return "no_auth_record";
  return a.last_sign_in_at ? "active" : "invited_never_signed_in";
}

const COC_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
const COC_UPLOAD_EXT = /\.(html?|pdf|docx?|jpe?g|png)$/i;
const COC_UPLOAD_TYPES: Record<string, string> = { pdf: "application/pdf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", htm: "text/html", html: "text/html" };

/** Validate a COC upload request and return its content type (same limits as the app's COC upload). */
export function checkCocUpload(fileName: string, bytes?: number | null): string {
  const name = String(fileName ?? "").trim();
  if (!name || /[\\/]/.test(name)) throw new Error("file_name: give the bare file name (no folders)");
  if (!COC_UPLOAD_EXT.test(name)) throw new Error("file_name: only PDF, DOC, DOCX, JPG, PNG or HTML files can be uploaded");
  if (bytes != null && (!Number.isFinite(bytes) || bytes <= 0 || bytes > COC_UPLOAD_MAX_BYTES)) throw new Error("bytes: must be between 1 and 50 MB");
  return COC_UPLOAD_TYPES[name.split(".").pop()!.toLowerCase()] ?? "application/octet-stream";
}

/** The pool object path must be a file directly in <siteId>/_pool/. */
export function isPoolPathOf(siteId: string, path: string): boolean {
  return new RegExp(`^${siteId.replace(/[^0-9a-f-]/gi, "")}/_pool/[0-9]+-[A-Za-z0-9._-]+$`).test(String(path ?? ""));
}


/** add_cocs input: array (or JSON string) of re-verification docs plus the shop each belongs to. */
export interface AddDoc extends SourceDoc { subsection_id: string }
export function parseAddDocs(input: unknown): AddDoc[] {
  const v = typeof input === "string" ? JSON.parse(input) : input;
  if (!Array.isArray(v) || !v.length) throw new Error("add_cocs: give docs, a non-empty array of {id, file, cert_no, cls_type, verdict, verdict_alt?, reason, rules, subsection_id, ...}");
  if (v.length > 200) throw new Error("add_cocs: at most 200 docs per call");
  const seen = new Set<string>();
  return v.map((d: Record<string, unknown>, i: number) => {
    const id = String(d.id ?? "");
    if (!/^add-[A-Za-z0-9._-]{3,60}$/.test(id)) throw new Error(`add_cocs doc ${i}: id must look like "add-<something>" (got "${id}")`);
    if (seen.has(id)) throw new Error(`add_cocs: duplicate id ${id}`);
    seen.add(id);
    const verdict = String(d.verdict ?? "");
    if (!["PASS", "FAIL", "REVIEW"].includes(verdict)) throw new Error(`add_cocs ${id}: verdict must be PASS, FAIL or REVIEW`);
    if (d.verdict_alt != null && !["PASS", "FAIL", "REVIEW"].includes(String(d.verdict_alt))) throw new Error(`add_cocs ${id}: verdict_alt must be PASS, FAIL or REVIEW`);
    if (!d.file || typeof d.file !== "string") throw new Error(`add_cocs ${id}: file (the renamed COC file name) is required`);
    if (!d.subsection_id || typeof d.subsection_id !== "string") throw new Error(`add_cocs ${id}: subsection_id is required`);
    if (!Array.isArray(d.rules)) throw new Error(`add_cocs ${id}: rules must be an array of {rule, res, note?, val?}`);
    if (d.copy_of) throw new Error(`add_cocs ${id}: copy_of is not supported here`);
    return {
      id, file: d.file, doc_class: String(d.doc_class ?? "electrical_coc"), cert_no: d.cert_no == null ? null : String(d.cert_no),
      cls_type: d.cls_type == null ? null : String(d.cls_type), verdict: verdict as SourceDoc["verdict"],
      verdict_alt: d.verdict_alt == null ? verdict : String(d.verdict_alt), reason: String(d.reason ?? ""),
      flags: Array.isArray(d.flags) ? d.flags.map(String) : [], rules: d.rules as SourceDoc["rules"],
      db: d.db == null ? null : String(d.db), building: d.building == null ? null : String(d.building),
      address: d.address == null ? null : String(d.address), date: d.date == null ? null : String(d.date),
      reg_person: d.reg_person == null ? null : String(d.reg_person), reg_no: d.reg_no == null ? null : String(d.reg_no),
      form: d.form == null ? null : String(d.form), confidence: d.confidence == null ? null : String(d.confidence),
      subsection_id: d.subsection_id,
    };
  });
}

export function createFortressTools(sb: SupabaseClient, store: Store, opts: { tokens: any; consumeToken: (t: string) => Promise<boolean>; isAdmin: boolean; userId?: string; portal?: PortalOpts }) {
  async function subsections(siteId: string) {
    return all((f, t) => sb.from("subsections").select("id, name, tenant_name, shop_number, meter_serial_number, is_coc_required, updated_at")
      .eq("site_id", siteId).is("deleted_at", null).order("id").range(f, t), "subsections");
  }

  const portal = () => {
    if (!opts.portal) throw new Error("portal tools are not configured on this server");
    return opts.portal;
  };

  /** Every portal user on the Fortress client, with role, agency scope, sign-in state and visible sites. */
  async function portalUsers() {
    const p = portal();
    // RLS shows user_clients / profiles / pending_user_invites of other people to Admins only; a
    // non-admin would get empty lists and every recipient would read as "not_a_user".
    if (!opts.isAdmin) throw new Error("portal user tools require the Admin role (other users' accounts are hidden from non-admins)");
    const [maps, agencies, sites, pending] = await Promise.all([
      all((f, t) => sb.from("user_clients").select("user_id, managing_agency_id, created_at").eq("client_id", store.client.id).order("user_id").range(f, t), "user_clients"),
      sb.from("managing_agencies").select("id, name").eq("client_id", store.client.id),
      all((f, t) => sb.from("sites").select("id, name, managing_agency_id").eq("client_id", store.client.id).order("name").range(f, t), "sites"),
      all((f, t) => sb.from("pending_user_invites").select("id, email, full_name, invited_at, created_at").order("id").range(f, t), "pending_user_invites"),
    ]);
    const agencyName = new Map((must(agencies, "managing_agencies") ?? []).map((a: Row) => [a.id, a.name]));
    const ids = maps.map((m) => m.user_id);
    const [profiles, roles, facts] = await Promise.all([
      Promise.all(chunks(ids).map((c) => all((f, t) => sb.from("profiles").select("id, email, full_name, company, job_title").in("id", c).order("id").range(f, t), "profiles"))).then((x) => x.flat()),
      Promise.all(chunks(ids).map((c) => all((f, t) => sb.from("user_roles").select("user_id, role").in("user_id", c).order("user_id").range(f, t), "user_roles"))).then((x) => x.flat()),
      ids.length ? p.authFacts(ids) : Promise.resolve(new Map<string, AuthFacts>()),
    ]);
    const prof = new Map(profiles.map((r) => [r.id, r]));
    const roleOf = new Map<string, string[]>();
    for (const r of roles) roleOf.set(r.user_id, [...(roleOf.get(r.user_id) ?? []), String(r.role)]);
    const users = maps.map((m) => {
      const pr = prof.get(m.user_id) ?? {};
      const visible = sites.filter((s) => !m.managing_agency_id || s.managing_agency_id === m.managing_agency_id);
      const a = facts.get(m.user_id);
      return {
        user_id: m.user_id, email: pr.email ?? null, full_name: pr.full_name ?? null, company: pr.company ?? null, job_title: pr.job_title ?? null,
        roles: roleOf.get(m.user_id) ?? [], agency_scope: m.managing_agency_id ? agencyName.get(m.managing_agency_id) ?? m.managing_agency_id : "all (fund level)",
        managing_agency_id: m.managing_agency_id, status: portalStatus(a), last_sign_in_at: a?.last_sign_in_at ?? null, invited_at: a?.invited_at ?? null,
        visible_site_ids: visible.map((s) => s.id), visible_sites: visible.length,
      };
    });
    const known = new Set(users.map((u) => normEmail(u.email)));
    const pendingOnly = pending.filter((r) => !known.has(normEmail(r.email)));
    return { users, pendingOnly, sites, agencyName };
  }

  /** Mark named shops as NOT requiring a COC (e.g. minisubs, generators). Shops that still hold live certificates are refused. */
  async function unsetCocRequired({ site_id, shops, dry_run = true, confirm_token }: { site_id: string; shops?: string[]; dry_run?: boolean; confirm_token?: string }) {
    if (!shops?.length) throw new Error("not_required: name the shops to unflag in `shops`");
    const site = await store.fortressSite(site_id);
    const [subs, certs] = await Promise.all([store.subsections(site_id), store.certificates(site_id, "id, subsection_id, superseded_at, review_status")]);
    const live = new Map<string, number>();
    for (const c of certs as Row[]) if (c.subsection_id && !c.superseded_at && c.review_status !== "rejected") live.set(c.subsection_id, (live.get(c.subsection_id) ?? 0) + 1);
    const want = new Set(shops.map((x) => x.trim().toUpperCase()));
    const match = subs.filter((x: Row) => want.has(String(x.name).trim().toUpperCase()));
    const unknown = [...want].filter((n) => !subs.some((x: Row) => String(x.name).trim().toUpperCase() === n));
    const held = match.filter((x: Row) => live.has(x.id)).map((x: Row) => ({ id: x.id, shop: x.name, live_certificates: live.get(x.id) }));
    const todo: { id: string; shop: string; tenant: string | null }[] = match.filter((x: Row) => x.is_coc_required === true && !live.has(x.id)).map((x: Row) => ({ id: String(x.id), shop: String(x.name), tenant: x.tenant_name ?? null }));
    const ids = todo.map((t) => t.id).sort();
    const state = sha256(canonical(subs.map((x: Row) => [x.id, x.is_coc_required]).sort()));
    const dataHash = sha256(canonical({ unflag: ids }));
    const summary = { site: { id: site.id, name: site.name.trim() }, coc_required_now: subs.filter((x: Row) => x.is_coc_required === true).length, to_unflag: ids.length, shops: todo, held_with_live_certificates: held, unknown_shops: unknown };
    if (dry_run) {
      return { ...summary, writes_nothing: true, confirm_token: ids.length ? opts.tokens.issue({ siteId: site.id, dataHash, planHash: state }) : null,
        note: ids.length ? "Apply with dry_run=false, not_required=true, the same shops and this confirm_token within 15 minutes." : "Nothing to unflag.", requires: "fortress.write scope and the Admin role" };
    }
    if (!opts.isAdmin) throw new Error("set_coc_required refused: requires the Admin role");
    const why = opts.tokens.check(confirm_token, { siteId: site.id, dataHash, planHash: state });
    if (why) throw new Error(`set_coc_required refused: ${why}`);
    if (!(await opts.consumeToken(confirm_token!))) throw new Error("set_coc_required refused: token already used");
    let result: unknown;
    try { result = await store.setCocRequired(site.id, ids, false); }
    catch (e) { await store.logWrite({ tool: "set_coc_required", status: "failed", site_id: site.id, site: site.name, planned: { unflag: ids.length }, error: e instanceof Error ? e.message : String(e) }); throw e; }
    const log = await store.logWrite({ tool: "set_coc_required", status: "ok", site_id: site.id, site: site.name, result, planned: { unflag: ids, before_flags: subs.map((x: Row) => [x.id, x.is_coc_required]) } });
    return { ...summary, written: result, log };
  }

  const portalSiteUrl = (siteId: string) => `${portal().origin}/client-portal/sites/${siteId}`;

  return {
    async list_portal_users() {
      const { users, pendingOnly } = await portalUsers();
      const by = users.reduce<Record<string, number>>((m, u) => ((m[u.status] = (m[u.status] ?? 0) + 1), m), {});
      return {
        client: store.client.name, total: users.length, by_status: by,
        users: users.map(({ visible_site_ids, ...u }) => u),
        pending_invites_not_sent_or_unlinked: pendingOnly.map((r) => ({ email: r.email, full_name: r.full_name, invited_at: r.invited_at, created_at: r.created_at })),
        note: "status: active = has signed in at least once; invited_never_signed_in = account exists but has never signed in (link may have expired). pending_user_invites rows are not linked to a client, so they are listed only when no Fortress user has that email.",
      };
    },

    async check_portal_access({ site_id, emails }: { site_id: string; emails: string[] }) {
      const site = await store.fortressSite(site_id);
      const { users, pendingOnly } = await portalUsers();
      const byEmail = new Map(users.map((u) => [normEmail(u.email), u]));
      const pendingByEmail = new Map(pendingOnly.map((r) => [normEmail(r.email), r]));
      // Emails held by accounts outside the Fortress client (staff or another client) - read via profiles under RLS.
      const asked = [...new Set(emails.map(normEmail).filter(Boolean))];
      const others = asked.length
        ? must(await sb.from("profiles").select("id, email").in("email", asked.filter((e) => !byEmail.has(e))), "profiles") ?? []
        : [];
      const otherEmails = new Set((others as Row[]).map((r) => normEmail(r.email)));
      const results = asked.map((e) => {
        if (!EMAIL.test(e)) return { email: e, verdict: "invalid_email", can_see_site: false };
        const u = byEmail.get(e);
        if (u) {
          const canSee = u.visible_site_ids.includes(site.id);
          return {
            email: e, full_name: u.full_name, agency_scope: u.agency_scope, status: u.status, last_sign_in_at: u.last_sign_in_at, can_see_site: canSee,
            verdict: !canSee ? "user_but_site_outside_scope" : u.status === "active" ? "ok" : "needs_resend",
          };
        }
        if (otherEmails.has(e)) return { email: e, verdict: "account_not_on_fortress_client", can_see_site: false };
        if (pendingByEmail.has(e)) return { email: e, verdict: "pending_invite_only", can_see_site: false, invited_at: pendingByEmail.get(e)!.invited_at };
        return { email: e, verdict: "not_a_user", can_see_site: false };
      });
      return {
        site: { id: site.id, name: site.name.trim() }, portal_url: portalSiteUrl(site.id),
        ok: results.filter((r) => r.verdict === "ok").length, needs_action: results.filter((r) => r.verdict !== "ok").length, results,
        note: "Only 'ok' recipients can open portal_url today. needs_resend / not_a_user / pending_invite_only can be fixed with invite_portal_users.",
      };
    },

    async get_portal_links({ site_id }: { site_id: string }) {
      const site = await store.fortressSite(site_id);
      const { data: s } = await sb.from("sites").select("managing_agency_id").eq("id", site.id).maybeSingle();
      const agencyId = (s as Row | null)?.managing_agency_id ?? null;
      const links = must(await sb.from("client_access_links").select("id, label, link_type, access_token, site_id, managing_agency_id, is_active, expires_at, last_accessed_at")
        .eq("client_id", store.client.id).eq("is_active", true), "client_access_links") as Row[] ?? [];
      const now = Date.now();
      const usable = links.filter((l) => (!l.expires_at || Date.parse(l.expires_at) > now)
        && (!l.site_id || l.site_id === site.id) && (!l.managing_agency_id || l.managing_agency_id === agencyId));
      return {
        site: { id: site.id, name: site.name.trim() },
        portal_url: portalSiteUrl(site.id), portal_login_required: true,
        share_links: usable.map((l) => ({
          label: l.label, link_type: l.link_type, scope: l.site_id ? "this site" : l.managing_agency_id ? "agency portfolio" : "whole Fortress portfolio",
          url: `${portal().origin}/${l.link_type === "client" ? "portfolio" : "review"}/${l.access_token}`, expires_at: l.expires_at, last_accessed_at: l.last_accessed_at,
        })),
        note: "portal_url needs a portal account that can see this site (check_portal_access). share_links open without a login - anyone holding the link can view, so treat them as forwardable.",
      };
    },

    /** Invite or re-invite Fortress portal users through the app's invite-user edge function. */
    async invite_portal_users({ users: req, dry_run = true, confirm_token }: { users: { email: string; full_name?: string; agency?: string }[]; dry_run?: boolean; confirm_token?: string }) {
      const p = portal();
      const { users, agencyName } = await portalUsers();
      const byEmail = new Map(users.map((u) => [normEmail(u.email), u]));
      const agencyByName = new Map([...agencyName.entries()].map(([id, n]) => [String(n).trim().toLowerCase(), id]));
      const asked = [...new Map(req.map((r) => [normEmail(r.email), r])).values()];
      const staffOrOther = asked.length
        ? new Set(((must(await sb.from("profiles").select("email").in("email", asked.map((r) => normEmail(r.email)).filter((e) => !byEmail.has(e))), "profiles") ?? []) as Row[]).map((r) => normEmail(r.email)))
        : new Set<string>();
      const plan: { email: string; full_name: string; action: "invite" | "resend"; managing_agency_id: string | null; agency: string }[] = [];
      const skipped: { email: string; why: string }[] = [];
      for (const r of asked) {
        const e = normEmail(r.email);
        if (!EMAIL.test(e)) { skipped.push({ email: e, why: "invalid email" }); continue; }
        const agencyKey = String(r.agency ?? "").trim().toLowerCase();
        if (!agencyKey) { skipped.push({ email: e, why: `agency is required (${[...agencyName.values()].join(", ")} or "all" for fund level)` }); continue; }
        const agencyId = agencyKey === "all" || agencyKey === "fund" ? null : agencyByName.get(agencyKey);
        if (agencyId === undefined) { skipped.push({ email: e, why: `unknown agency "${r.agency}" (use ${[...agencyName.values()].join(", ")} or "all")` }); continue; }
        const u = byEmail.get(e);
        if (u) {
          if (u.status === "active") { skipped.push({ email: e, why: "already active on the portal" }); continue; }
          if (u.roles.some((x) => x !== "Client")) { skipped.push({ email: e, why: `account has role(s) ${u.roles.join(", ")}; not touched` }); continue; }
          if ((u.managing_agency_id ?? null) !== agencyId) { skipped.push({ email: e, why: `agency scope differs (${u.agency_scope}); change it in the app, not here` }); continue; }
          plan.push({ email: e, full_name: r.full_name ?? u.full_name ?? "", action: "resend", managing_agency_id: agencyId, agency: u.agency_scope });
          continue;
        }
        if (staffOrOther.has(e)) { skipped.push({ email: e, why: "account exists outside the Fortress client (staff or another client); not touched" }); continue; }
        plan.push({ email: e, full_name: r.full_name ?? "", action: "invite", managing_agency_id: agencyId, agency: agencyId ? agencyName.get(agencyId)! : "all (fund level)" });
      }
      plan.sort((a, b) => a.email.localeCompare(b.email));
      const dataHash = sha256(canonical(plan));
      const state = sha256(canonical(users.map((u) => [u.user_id, u.status, u.managing_agency_id]).sort()));
      if (dry_run) {
        return {
          writes_nothing: true, to_invite: plan.filter((x) => x.action === "invite"), to_resend: plan.filter((x) => x.action === "resend"), skipped,
          confirm_token: plan.length ? opts.tokens.issue({ siteId: store.client.id, dataHash, planHash: state }) : null,
          note: "Applying emails each person their login details with a generated temporary password they must change at first sign-in (role Client on Fortress_Fund, agency scope as listed). For a re-send this replaces their unused temporary password. Requires fortress.write and the Admin role.",
        };
      }
      if (!opts.isAdmin) throw new Error("invite refused: requires the Admin role");
      const why = opts.tokens.check(confirm_token, { siteId: store.client.id, dataHash, planHash: state });
      if (why) throw new Error(`invite refused: ${why}`);
      if (!(await opts.consumeToken(confirm_token!))) throw new Error("invite refused: token already used");
      const results: { email: string; action: string; ok: boolean; status: number; error?: string }[] = [];
      for (const x of plan) {
        // Login details with a generated temporary password (forced change at first
        // sign-in): invite-user no longer sends single-use invite links.
        const r = await p.inviteUser({
          email: x.email, fullName: x.full_name, role: "Client", clientId: store.client.id,
          temporaryPassword: generateInitialPassword(), deliverByEmail: true,
          ...(x.managing_agency_id ? { managingAgencyId: x.managing_agency_id } : {}), ...(x.action === "resend" ? { isResend: true } : {}),
        });
        const b = r.body as Row | null;
        const ok = r.ok && b?.success !== false;
        results.push({ email: x.email, action: x.action, ok, status: r.status, ...(ok ? {} : { error: String(b?.error ?? b?.message ?? `HTTP ${r.status}`) }) });
      }
      const log = await store.logWrite({ tool: "invite_portal_users", status: results.every((r) => r.ok) ? "ok" : "partial", site: store.client.name, results });
      return { results, sent: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, skipped, log };
    },

    /** Re-sign strict-signed rows to the judgement verdict (ruling of 27 Oct 2026). June 2026 rows are never touched. */
    async resign_signed_verdicts({ site_id, dry_run = true, confirm_token }: { site_id: string; dry_run?: boolean; confirm_token?: string }) {
      const site = await store.fortressSite(site_id);
      const [rows, batches] = await Promise.all([
        store.certificates(site_id, "id, subsection_id, cert_no, review_status, verdict, rules, proposed_verdict_alt, rule_results, superseded_at, signed_off_at, import_batch_id, sign_off_note, coc_document_id"),
        store.batches(site_id),
      ]);
      const juneBatch = new Set(batches.filter((b: Row) => isJune2026(b.created_at)).map((b: Row) => b.id));
      const same = (a: unknown, b: unknown) => canonical(a ?? null) === canonical(b ?? null);
      const candidates = rows.filter((r: Row) => r.review_status === "signed_off" && r.signed_off_at && !r.superseded_at
        && String(r.proposed_verdict_alt ?? "").trim() && r.rule_results
        && (r.verdict !== r.proposed_verdict_alt || !same(r.rules, judgementRules(r.rule_results as RuleResult[]))));
      const held = candidates.filter((r: Row) => juneBatch.has(r.import_batch_id)).map((r: Row) => ({ id: r.id, cert_no: r.cert_no, why: "June 2026 row (read-only)" }));
      const todo = candidates.filter((r: Row) => !juneBatch.has(r.import_batch_id));
      const ids = todo.map((r: Row) => r.id).sort();
      const state = sha256(canonical(rows.map((r: Row) => [r.id, r.review_status, r.verdict, r.rules, r.proposed_verdict_alt, r.superseded_at, r.signed_off_at]).sort()));
      const dataHash = sha256(canonical({ resign: ids }));

      const coc = await loadSiteCocData(site_id, sb);
      const before = cocCounts(buildSiteCocModel({ ...coc, siteId: site_id, siteName: site.name }));
      const idSet = new Set(ids);
      const after = cocCounts(buildSiteCocModel({
        ...coc, siteId: site_id, siteName: site.name,
        certificates: coc.certificates.map((r) => idSet.has(r.id) ? { ...r, verdict: (r as Row).proposed_verdict_alt, rules: judgementRules((r as Row).rule_results as RuleResult[]) } : r),
      }));
      const changes = todo.map((r: Row) => ({ id: r.id, cert_no: r.cert_no, verdict_now: r.verdict, verdict_after: r.proposed_verdict_alt, rules_only: r.verdict === r.proposed_verdict_alt }));
      const summary = { site: { id: site.id, name: site.name.trim() }, to_resign: ids.length, verdict_changes: changes.filter((c) => !c.rules_only).length, rules_only_changes: changes.filter((c) => c.rules_only).length, held, before, after };
      if (dry_run) {
        return {
          ...summary, writes_nothing: true, changes: changes.slice(0, 100),
          confirm_token: ids.length ? opts.tokens.issue({ siteId: site.id, dataHash, planHash: state }) : null,
          note: ids.length ? "Apply with dry_run=false and this confirm_token within 15 minutes; refused if the site's COC rows change." : "Every signed-off row already carries its judgement verdict.",
          requires: "fortress.write scope and the Admin role",
        };
      }
      if (!opts.isAdmin) throw new Error("re-sign refused: requires the Admin role");
      const why = opts.tokens.check(confirm_token, { siteId: site.id, dataHash, planHash: state });
      if (why) throw new Error(`re-sign refused: ${why}`);
      if (!(await opts.consumeToken(confirm_token!))) throw new Error("re-sign refused: token already used");
      const snap = await store.exportSnapshot(site.id, "before resign_signed_verdicts (judgement)");
      let result: unknown;
      try {
        const stamp = `re-signed to judgement ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`;
        result = await store.resignJudgement(site.id, todo.map((r: Row) => ({
          id: r.id, verdict_alt: r.proposed_verdict_alt, rules: judgementRules(r.rule_results as RuleResult[]), coc_document_id: r.coc_document_id ?? null,
          note: [String(r.sign_off_note ?? "").trim(), `${stamp} (was ${r.verdict ?? "blank"})`].filter(Boolean).join(" | "),
        })));
      } catch (e) {
        await store.logWrite({ tool: "resign_signed_verdicts", status: "failed", site_id: site.id, site: site.name, planned: { ids: ids.length }, snapshot: snap.path, error: e instanceof Error ? e.message : String(e) });
        throw e;
      }
      const log = await store.logWrite({ tool: "resign_signed_verdicts", status: "ok", site_id: site.id, site: site.name, result, planned: { ids: ids.length }, snapshot: snap.path });
      return { ...summary, written: result, snapshot: snap.path, log };
    },

    /** A reviewer's corrections to SIGNED-OFF rows after re-reading the scans: per row, the rules whose
     *  result the scan contradicts (judgement vocabulary: PASS / FAIL / CV / N/A / ASSERTED / FLAG), the
     *  resulting final verdict and the reasons text. The batch's proposed verdict and rule_results are
     *  never touched (audit trail); June 2026 rows are held. */
    async correct_signed_verdicts({ site_id, corrections, dry_run = true, confirm_token }: { site_id: string; corrections?: unknown; dry_run?: boolean; confirm_token?: string }) {
      const site = await store.fortressSite(site_id);
      const list = parseCorrections(corrections);
      if (!list.length) throw new Error("corrections: give at least one {id, rules, verdict, reasons, note}");
      const [rows, batches] = await Promise.all([
        store.certificates(site_id, "id, subsection_id, cert_no, review_status, verdict, rules, reasons, proposed_verdict_alt, rule_results, superseded_at, signed_off_at, import_batch_id, sign_off_note, coc_document_id"),
        store.batches(site_id),
      ]);
      const juneBatch = new Set(batches.filter((b: Row) => isJune2026(b.created_at)).map((b: Row) => b.id));
      const byId = new Map<string, Row>(rows.map((r: Row) => [r.id, r]));
      const held: { id: string; cert_no?: string; why: string }[] = [];
      const todo: { id: string; cert_no: string | null; review_status: string; input_note: string; verdict_now: string | null; verdict_after: string; rules_after: Record<string, string>; reasons: string; note: string; coc_document_id: string | null }[] = [];
      const rowErrors: string[] = [];
      for (const c of list) {
        const r = byId.get(c.id);
        if (!r) { held.push({ id: c.id, why: "not a certificate row of this site" }); continue; }
        const legacyFinal = r.review_status === "final" && !r.superseded_at; // older import rows, never signed off: same correction path
        if (!legacyFinal && (r.review_status !== "signed_off" || !r.signed_off_at || r.superseded_at)) { held.push({ id: c.id, cert_no: r.cert_no, why: `not a live signed-off or final row (${r.review_status}${r.superseded_at ? ", superseded" : ""})` }); continue; }
        if (juneBatch.has(r.import_batch_id)) { held.push({ id: c.id, cert_no: r.cert_no, why: "June 2026 row (read-only)" }); continue; }
        const rulesAfter: Record<string, string> = { ...(r.rules ?? {}) };
        for (const [code, res] of Object.entries(c.rules)) {
          if (!/^[ABCD]\d{1,2}$/.test(code)) throw new Error(`corrections ${c.id}: bad rule code ${code}`);
          if (!CORRECTION_RES.has(res)) throw new Error(`corrections ${c.id}: ${code} result must be one of ${[...CORRECTION_RES].join("/")}, got ${res}`);
          rulesAfter[code] = res;
        }
        const anyFail = Object.values(rulesAfter).some((v) => String(v).toUpperCase() === "FAIL");
        const verdict = c.verdict ?? (anyFail ? "FAIL" : Object.values(rulesAfter).some((v) => ["CV", "REVIEW"].includes(String(v).toUpperCase())) ? "REVIEW" : "PASS");
        if (anyFail && !verdict.toUpperCase().startsWith("FAIL")) { rowErrors.push(`${c.id}: a FAIL rule remains (${Object.entries(rulesAfter).filter(([, v]) => String(v).toUpperCase() === "FAIL").map(([k]) => k).join(", ")}) but verdict is ${verdict}; stored rules ${JSON.stringify(r.rules ?? {})}`); continue; }
        if (!anyFail && verdict.toUpperCase().startsWith("FAIL")) { rowErrors.push(`${c.id}: verdict FAIL but no rule fails after the correction; stored rules ${JSON.stringify(r.rules ?? {})}`); continue; }
        const stamp = `corrected ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC after re-reading the scan`;
        todo.push({
          id: c.id, cert_no: r.cert_no, review_status: r.review_status, verdict_now: r.verdict, verdict_after: verdict, rules_after: rulesAfter, reasons: c.reasons || String(r.reasons ?? ""),
          input_note: c.note,
          note: [String(r.sign_off_note ?? "").trim(), `${stamp}: ${c.note} (was ${r.verdict ?? "blank"})`].filter(Boolean).join(" | "),
          coc_document_id: r.coc_document_id ?? null,
        });
      }
      if (rowErrors.length) throw new Error(`corrections refused for ${rowErrors.length} row(s):\n${rowErrors.join("\n")}`);
      const ids = todo.map((t) => t.id).sort();
      const state = sha256(canonical(rows.map((r: Row) => [r.id, r.review_status, r.verdict, r.rules, r.reasons, r.superseded_at, r.signed_off_at]).sort()));
      // Hash the caller's input note, not the stamped note: the stamp carries the minute, so a dry run and its apply
      // a minute apart would never match.
      const dataHash = sha256(canonical({ correct: todo.map((t) => [t.id, t.verdict_after, t.rules_after, t.reasons, t.input_note]) }));
      const coc = await loadSiteCocData(site_id, sb);
      const before = cocCounts(buildSiteCocModel({ ...coc, siteId: site_id, siteName: site.name }));
      const patch = new Map(todo.map((t) => [t.id, t]));
      const after = cocCounts(buildSiteCocModel({
        ...coc, siteId: site_id, siteName: site.name,
        certificates: coc.certificates.map((r) => patch.has(r.id) ? { ...r, verdict: patch.get(r.id)!.verdict_after, rules: patch.get(r.id)!.rules_after } : r),
      }));
      const changes = todo.map((t) => ({ id: t.id, cert_no: t.cert_no, verdict_now: t.verdict_now, verdict_after: t.verdict_after, rules_changed: Object.keys(list.find((c) => c.id === t.id)!.rules), reasons_after: t.reasons }));
      const summary = { site: { id: site.id, name: site.name.trim() }, to_correct: ids.length, verdict_changes: changes.filter((c) => c.verdict_now !== c.verdict_after).length, held, before, after };
      if (dry_run) {
        return {
          ...summary, writes_nothing: true, changes,
          confirm_token: ids.length ? opts.tokens.issue({ siteId: site.id, dataHash, planHash: state }) : null,
          note: ids.length ? "Apply with dry_run=false, the same corrections and this confirm_token within 15 minutes; refused if the site's COC rows change." : "Nothing to correct.",
          requires: "fortress.write scope and the Admin role",
        };
      }
      if (!opts.isAdmin) throw new Error("correction refused: requires the Admin role");
      const why = opts.tokens.check(confirm_token, { siteId: site.id, dataHash, planHash: state });
      if (why) throw new Error(`correction refused: ${why}`);
      if (!(await opts.consumeToken(confirm_token!))) throw new Error("correction refused: token already used");
      const snap = await store.exportSnapshot(site.id, "before correct_signed_verdicts");
      let result: unknown;
      try {
        result = await store.correctSigned(site.id, todo.map((t) => ({ id: t.id, review_status: t.review_status, verdict: t.verdict_after, rules: t.rules_after, reasons: t.reasons, note: t.note, coc_document_id: t.coc_document_id })));
      } catch (e) {
        await store.logWrite({ tool: "correct_signed_verdicts", status: "failed", site_id: site.id, site: site.name, planned: { ids: ids.length }, snapshot: snap.path, error: e instanceof Error ? e.message : String(e) });
        throw e;
      }
      const log = await store.logWrite({ tool: "correct_signed_verdicts", status: "ok", site_id: site.id, site: site.name, result, planned: { ids: ids.length, changes }, snapshot: snap.path });
      return { ...summary, written: result, snapshot: snap.path, log };
    },

    /** Flag a site's shops as COC-required (all shops not yet flagged, or the named ones). */
    async set_coc_required({ site_id, shops, not_required, dry_run = true, confirm_token }: { site_id: string; shops?: string[]; not_required?: boolean; dry_run?: boolean; confirm_token?: string }) {
      if (not_required) return unsetCocRequired({ site_id, shops, dry_run, confirm_token });
      const site = await store.fortressSite(site_id);
      const [subs, certs] = await Promise.all([store.subsections(site_id), store.certificates(site_id, "id, subsection_id, superseded_at, review_status")]);
      const withCert = new Set(certs.filter((c: Row) => c.subsection_id && !c.superseded_at && c.review_status !== "rejected").map((c: Row) => c.subsection_id));
      const want = shops?.length ? new Set(shops.map((x) => x.trim().toUpperCase())) : null;
      const todo: { id: string; shop: string; tenant: string | null; has_certificates: boolean }[] = subs
        .filter((x: Row) => x.is_coc_required !== true && (!want || want.has(String(x.name).trim().toUpperCase())))
        .map((x: Row) => ({ id: String(x.id), shop: String(x.name), tenant: x.tenant_name ?? null, has_certificates: withCert.has(x.id) }));
      const unknown = want ? [...want].filter((n) => !subs.some((x: Row) => String(x.name).trim().toUpperCase() === n)) : [];
      const ids = todo.map((t) => t.id).sort();
      const state = sha256(canonical(subs.map((x: Row) => [x.id, x.is_coc_required]).sort()));
      const dataHash = sha256(canonical({ flag: ids }));
      const summary = { site: { id: site.id, name: site.name.trim() }, shops_total: subs.length, coc_required_now: subs.filter((x: Row) => x.is_coc_required === true).length, to_flag: ids.length, with_certificates: todo.filter((t) => t.has_certificates).length, unknown_shops: unknown, shops: todo };
      if (dry_run) {
        return { ...summary, writes_nothing: true, confirm_token: ids.length ? opts.tokens.issue({ siteId: site.id, dataHash, planHash: state }) : null,
          note: ids.length ? "Apply with dry_run=false and this confirm_token within 15 minutes; refused if the site's shop flags change." : "Nothing to flag.", requires: "fortress.write scope and the Admin role" };
      }
      if (!opts.isAdmin) throw new Error("set_coc_required refused: requires the Admin role");
      const why = opts.tokens.check(confirm_token, { siteId: site.id, dataHash, planHash: state });
      if (why) throw new Error(`set_coc_required refused: ${why}`);
      if (!(await opts.consumeToken(confirm_token!))) throw new Error("set_coc_required refused: token already used");
      let result: unknown;
      try { result = await store.setCocRequired(site.id, ids); }
      catch (e) { await store.logWrite({ tool: "set_coc_required", status: "failed", site_id: site.id, site: site.name, planned: { ids: ids.length }, error: e instanceof Error ? e.message : String(e) }); throw e; }
      const log = await store.logWrite({ tool: "set_coc_required", status: "ok", site_id: site.id, site: site.name, result, planned: { ids: ids.length, before_flags: subs.map((x: Row) => [x.id, x.is_coc_required]) } });
      return { ...summary, written: result, log };
    },

    /** Park certificate rows that must not count as 'rejected' (kept for audit): duplicates / blank shells of a
     *  certificate already on file, certificates filed under the wrong site, tenancies that no longer exist. */
    async reject_cocs({ site_id, rows: input, dry_run = true, confirm_token }: { site_id: string; rows?: unknown; dry_run?: boolean; confirm_token?: string }) {
      const site = await store.fortressSite(site_id);
      const list = parseRowNotes(input, "reject");
      if (!list.length) throw new Error("reject: give at least one {id, note}");
      const [rows, batches] = await Promise.all([store.certificates(site_id, "id, cert_no, subsection_id, review_status, superseded_at, verdict, import_batch_id"), store.batches(site_id)]);
      const juneBatch = new Set(batches.filter((b: Row) => isJune2026(b.created_at)).map((b: Row) => b.id));
      const byId = new Map<string, Row>(rows.map((r: Row) => [r.id, r]));
      const held: { id: string; cert_no?: string; why: string }[] = [];
      const todo: { id: string; cert_no: string | null; review_status: string; verdict: string | null; linked: boolean; note: string }[] = [];
      for (const x of list) {
        const r = byId.get(x.id);
        if (!r) { held.push({ id: x.id, why: "not a certificate row of this site" }); continue; }
        if (r.superseded_at || r.review_status === "rejected") { held.push({ id: x.id, cert_no: r.cert_no, why: "not a live row" }); continue; }
        if (juneBatch.has(r.import_batch_id)) { held.push({ id: x.id, cert_no: r.cert_no, why: "June 2026 row (read-only)" }); continue; }
        todo.push({ id: x.id, cert_no: r.cert_no ?? null, review_status: r.review_status, verdict: r.verdict ?? null, linked: !!r.subsection_id, note: x.note });
      }
      const ids = todo.map((t) => t.id).sort();
      const state = sha256(canonical(rows.map((r: Row) => [r.id, r.review_status, r.superseded_at]).sort()));
      const dataHash = sha256(canonical({ reject: todo.map((t) => [t.id, t.note]).sort() }));
      const summary = { site: { id: site.id, name: site.name.trim() }, to_reject: ids.length, signed_off: todo.filter((t) => t.review_status === "signed_off").length, held, rows: todo };
      if (dry_run) {
        return { ...summary, writes_nothing: true, confirm_token: ids.length ? opts.tokens.issue({ siteId: site.id, dataHash, planHash: state }) : null,
          note: ids.length ? "Apply with dry_run=false, the same rows and this confirm_token within 15 minutes. Signed-off rows need the withdraw_coc_certificate migration (20261102090000)." : "Nothing to reject.", requires: "fortress.write scope and the Admin role" };
      }
      if (!opts.isAdmin) throw new Error("reject refused: requires the Admin role");
      const why = opts.tokens.check(confirm_token, { siteId: site.id, dataHash, planHash: state });
      if (why) throw new Error(`reject refused: ${why}`);
      if (!(await opts.consumeToken(confirm_token!))) throw new Error("reject refused: token already used");
      const snap = await store.exportSnapshot(site.id, "before reject_cocs");
      let result: unknown;
      try { result = await store.rejectCertificates(site.id, todo.map((t) => ({ id: t.id, review_status: t.review_status, note: `rejected ${new Date().toISOString().slice(0, 10)} via mcp reject_cocs: ${t.note}` }))); }
      catch (e) { await store.logWrite({ tool: "reject_cocs", status: "failed", site_id: site.id, site: site.name, planned: { ids }, snapshot: snap.path, error: e instanceof Error ? e.message : String(e) }); throw e; }
      const log = await store.logWrite({ tool: "reject_cocs", status: "ok", site_id: site.id, site: site.name, result, planned: { rows: todo }, snapshot: snap.path });
      return { ...summary, written: result, snapshot: snap.path, log };
    },

    /** Soft-delete shops that do not belong to the site (deleted_at set; reversible). Refuses shops with live certificates. */
    async delete_subsections({ site_id, subsections: input, dry_run = true, confirm_token }: { site_id: string; subsections?: unknown; dry_run?: boolean; confirm_token?: string }) {
      const site = await store.fortressSite(site_id);
      const list = parseRowNotes(input, "delete_subsections");
      if (!list.length) throw new Error("delete_subsections: give at least one {id, note}");
      const [subs, certs] = await Promise.all([store.subsections(site_id), store.certificates(site_id, "id, subsection_id, superseded_at, review_status")]);
      const byId = new Map<string, Row>(subs.map((x: Row) => [String(x.id), x]));
      const live = new Map<string, number>();
      for (const c of certs as Row[]) if (c.subsection_id && !c.superseded_at && c.review_status !== "rejected") live.set(c.subsection_id, (live.get(c.subsection_id) ?? 0) + 1);
      const held: { id: string; shop?: string; why: string }[] = [];
      const todo: { id: string; shop: string; tenant: string | null; note: string }[] = [];
      for (const x of list) {
        const s0 = byId.get(x.id);
        if (!s0) { held.push({ id: x.id, why: "not a live shop of this site" }); continue; }
        if (live.get(x.id)) { held.push({ id: x.id, shop: s0.name, why: `${live.get(x.id)} live certificate row(s) still linked` }); continue; }
        todo.push({ id: x.id, shop: String(s0.name), tenant: s0.tenant_name ?? null, note: x.note });
      }
      const ids = todo.map((t) => t.id).sort();
      const state = sha256(canonical(subs.map((x: Row) => x.id).sort()));
      const dataHash = sha256(canonical({ delete: ids }));
      const summary = { site: { id: site.id, name: site.name.trim() }, shops_now: subs.length, to_delete: ids.length, held, shops: todo };
      if (dry_run) {
        return { ...summary, writes_nothing: true, confirm_token: ids.length ? opts.tokens.issue({ siteId: site.id, dataHash, planHash: state }) : null,
          note: ids.length ? "Apply with dry_run=false, the same list and this confirm_token within 15 minutes." : "Nothing to delete.", requires: "fortress.write scope and the Admin role" };
      }
      if (!opts.isAdmin) throw new Error("delete_subsections refused: requires the Admin role");
      const why = opts.tokens.check(confirm_token, { siteId: site.id, dataHash, planHash: state });
      if (why) throw new Error(`delete_subsections refused: ${why}`);
      if (!(await opts.consumeToken(confirm_token!))) throw new Error("delete_subsections refused: token already used");
      const snap = await store.exportSnapshot(site.id, "before delete_subsections");
      let result: unknown;
      try { result = await store.deleteSubsections(site.id, ids); }
      catch (e) { await store.logWrite({ tool: "delete_subsections", status: "failed", site_id: site.id, site: site.name, planned: { ids }, snapshot: snap.path, error: e instanceof Error ? e.message : String(e) }); throw e; }
      const log = await store.logWrite({ tool: "delete_subsections", status: "ok", site_id: site.id, site: site.name, result, planned: { shops: todo }, snapshot: snap.path });
      return { ...summary, written: result, snapshot: snap.path, log };
    },

    /** Swap the name and address of two Fortress sites whose records were set up the wrong way round
     *  (each site's shops and inspections belong to the other's name). Nothing else changes. */
    async swap_site_names({ site_id, other_site_id, dry_run = true, confirm_token }: { site_id: string; other_site_id?: string; dry_run?: boolean; confirm_token?: string }) {
      if (!other_site_id || !/^[0-9a-f-]{36}$/i.test(String(other_site_id))) throw new Error("swap_site_names: other_site_id (uuid) is required");
      if (other_site_id === site_id) throw new Error("swap_site_names: the two sites must differ");
      const [a, b] = [await store.fortressSite(site_id), await store.fortressSite(other_site_id)];
      const state = sha256(canonical([[a.id, a.name, a.address], [b.id, b.name, b.address]]));
      const dataHash = sha256(canonical({ swap: [a.id, b.id] }));
      const summary = { before: [{ id: a.id, name: a.name, address: a.address }, { id: b.id, name: b.name, address: b.address }],
        after: [{ id: a.id, name: b.name, address: b.address }, { id: b.id, name: a.name, address: a.address }] };
      if (dry_run) return { ...summary, writes_nothing: true, confirm_token: opts.tokens.issue({ siteId: a.id, dataHash, planHash: state }), requires: "fortress.write scope and the Admin role" };
      if (!opts.isAdmin) throw new Error("swap refused: requires the Admin role");
      const why = opts.tokens.check(confirm_token, { siteId: a.id, dataHash, planHash: state });
      if (why) throw new Error(`swap refused: ${why}`);
      if (!(await opts.consumeToken(confirm_token!))) throw new Error("swap refused: token already used");
      let result: unknown;
      try { result = await store.swapSiteNames(a, b); }
      catch (e) { await store.logWrite({ tool: "swap_site_names", status: "failed", site_id: a.id, site: a.name, planned: summary, error: e instanceof Error ? e.message : String(e) }); throw e; }
      const log = await store.logWrite({ tool: "swap_site_names", status: "ok", site_id: a.id, site: a.name, result, planned: summary });
      return { ...summary, written: result, log };
    },

    /** Move live certificate rows filed under the wrong site to the right site, linked to a shop there. */
    async move_cocs({ site_id, to_site_id, rows: input, dry_run = true, confirm_token }: { site_id: string; to_site_id?: string; rows?: unknown; dry_run?: boolean; confirm_token?: string }) {
      // to_site_id omitted or equal to site_id: relink certificates to another shop on the SAME site.
      if (!to_site_id) to_site_id = site_id;
      const sameSite = to_site_id === site_id;
      const [from, to] = [await store.fortressSite(site_id), await store.fortressSite(to_site_id)];
      const list = parseAssignments(input);
      if (!list.length) throw new Error("move_cocs: give at least one {id, subsection_id (shop on the target site), note}");
      const [rows, batches, subs] = await Promise.all([store.certificates(site_id, "id, cert_no, subsection_id, superseded_at, review_status, import_batch_id"), store.batches(site_id), store.subsections(to_site_id)]);
      const juneBatch = new Set(batches.filter((b: Row) => isJune2026(b.created_at)).map((b: Row) => b.id));
      const byId = new Map<string, Row>(rows.map((r: Row) => [r.id, r]));
      const subName = new Map<string, string>(subs.map((x: Row) => [String(x.id), String(x.name)] as [string, string]));
      const held: { id: string; why: string }[] = [];
      const todo: { id: string; cert_no: string | null; subsection_id: string; shop: string; note: string }[] = [];
      for (const x of list) {
        const r = byId.get(x.id);
        if (!subName.has(x.subsection_id)) throw new Error(`move_cocs ${x.id}: ${x.subsection_id} is not a shop of the target site`);
        if (!r || r.superseded_at || r.review_status === "rejected") { held.push({ id: x.id, why: !r ? "not a certificate row of the source site" : "not a live row" }); continue; }
        if (juneBatch.has(r.import_batch_id)) { held.push({ id: x.id, why: "June 2026 row (read-only)" }); continue; }
        if (sameSite && r.subsection_id === x.subsection_id) { held.push({ id: x.id, why: "already on that shop" }); continue; }
        todo.push({ id: x.id, cert_no: r.cert_no ?? null, subsection_id: x.subsection_id, shop: subName.get(x.subsection_id)!, note: x.note });
      }
      const state = sha256(canonical(rows.map((r: Row) => [r.id, r.subsection_id, r.superseded_at]).sort()));
      const dataHash = sha256(canonical({ move: to.id, sameSite, rows: todo.map((t) => [t.id, t.subsection_id, t.note]).sort() }));
      const summary = { from: { id: from.id, name: from.name.trim() }, to: { id: to.id, name: to.name.trim() }, same_site_relink: sameSite, to_move: todo.length, held, rows: todo };
      if (dry_run) return { ...summary, writes_nothing: true, confirm_token: todo.length ? opts.tokens.issue({ siteId: from.id, dataHash, planHash: state }) : null, requires: "fortress.write scope and the Admin role" };
      if (!opts.isAdmin) throw new Error("move refused: requires the Admin role");
      const why = opts.tokens.check(confirm_token, { siteId: from.id, dataHash, planHash: state });
      if (why) throw new Error(`move refused: ${why}`);
      if (!(await opts.consumeToken(confirm_token!))) throw new Error("move refused: token already used");
      const snap = await store.exportSnapshot(from.id, "before move_cocs");
      const snapTo = sameSite ? snap : await store.exportSnapshot(to.id, "before move_cocs (target)");
      const stamp = new Date().toISOString().slice(0, 10);
      let result: unknown;
      try { result = await store.moveCertificates(from.id, to.id, todo.map((t) => ({ id: t.id, subsection_id: t.subsection_id, note: sameSite ? `relinked ${stamp} to ${t.shop} by mcp move_cocs: ${t.note}` : `moved ${stamp} from site ${from.name.trim()} by mcp move_cocs: ${t.note}` }))); }
      catch (e) { await store.logWrite({ tool: "move_cocs", status: "failed", site_id: from.id, site: from.name, planned: { to: to.id, rows: todo.length }, snapshot: snap.path, error: e instanceof Error ? e.message : String(e) }); throw e; }
      const log = await store.logWrite({ tool: "move_cocs", status: "ok", site_id: from.id, site: from.name, result, planned: { to: to.id, rows: todo }, snapshot: sameSite ? snap.path : [snap.path, snapTo.path].join(" ; ") });
      return { ...summary, written: result, snapshot: sameSite ? [snap.path] : [snap.path, snapTo.path], log };
    },

    /** Add newly received COCs to a site as PROPOSED re-verification rows, without touching any existing row
     *  (replace_cocs needs the site's whole verdicts.json, because rows a batch no longer carries are
     *  superseded). Each doc is linked to the shop the caller gives; older live rows of the SAME certificate on
     *  the SAME shop (never June 2026 rows) go into supersedes_ids, so sign-off replaces them. Same insert
     *  path as replace_cocs (fortress_replace_cocs, adds only). Sign off afterwards with sign_off_verdicts. */
    async add_cocs({ site_id, docs: input, dry_run = true, confirm_token }: { site_id: string; docs?: unknown; dry_run?: boolean; confirm_token?: string }) {
      const site = await store.fortressSite(site_id);
      const docs = parseAddDocs(input);
      const [existing, juneIds, subs] = await Promise.all([
        store.certificates(site_id, "id, cert_no, cert_no_norm, subsection_id, superseded_at, review_status, record_key, import_batch_id"),
        store.juneIds(site_id),
        store.subsections(site_id),
      ]);
      const subName = new Map<string, string>(subs.map((x: Row) => [String(x.id), String(x.name)] as [string, string]));
      const keys = new Set(existing.map((r: Row) => r.record_key).filter(Boolean));
      const adds: { row: ProposedRow; subsection_id: string; coc_document_id: null; eval_document_id: null; supersedes_ids: string[] }[] = [];
      const lines: { record_key: string; cert_no: string | null; shop: string; verdict: string; supersedes: number; supersedes_june_skipped: number }[] = [];
      for (const d of docs) {
        if (keys.has(d.id)) throw new Error(`add_cocs ${d.id}: record_key already exists on this site`);
        if (!subName.has(d.subsection_id)) throw new Error(`add_cocs ${d.id}: ${d.subsection_id} is not a shop of this site`);
        const digits = certDigits(d.cert_no);
        const same = digits ? existing.filter((r: Row) => !r.superseded_at && r.review_status !== "rejected" && r.subsection_id === d.subsection_id && certDigits(r.cert_no_norm ?? r.cert_no) === digits) : [];
        const sup = same.filter((r: Row) => !juneIds.has(r.id)).map((r: Row) => String(r.id)).sort();
        const row = toProposedRow(site.name, { ...d, doc_class: d.doc_class ?? "electrical_coc", cert_norm: digits || null }, [], sha256);
        adds.push({ row, subsection_id: d.subsection_id, coc_document_id: null, eval_document_id: null, supersedes_ids: sup });
        lines.push({ record_key: d.id, cert_no: d.cert_no, shop: subName.get(d.subsection_id)!, verdict: `${d.verdict}${d.verdict_alt && d.verdict_alt !== d.verdict ? ` (alt ${d.verdict_alt})` : ""}`, supersedes: sup.length, supersedes_june_skipped: same.length - sup.length });
        keys.add(d.id);
      }
      adds.sort((x, y) => x.row.record_key.localeCompare(y.row.record_key));
      const plan = { adds, updates: [], superseded: [] };
      const state = sha256(canonical(existing.map((r: Row) => [r.id, r.subsection_id, r.superseded_at, r.review_status]).sort()));
      const dataHash = sha256(canonical(docs));
      const summary = { site: { id: site.id, name: site.name.trim() }, to_add: adds.length, rows: lines };
      if (dry_run) return { ...summary, writes_nothing: true, confirm_token: adds.length ? opts.tokens.issue({ siteId: site.id, dataHash, planHash: state }) : null, requires: "fortress.write scope and the Admin role" };
      if (!opts.isAdmin) throw new Error("add_cocs refused: requires the Admin role");
      const why = opts.tokens.check(confirm_token, { siteId: site.id, dataHash, planHash: state });
      if (why) throw new Error(`add_cocs refused: ${why}`);
      if (!(await opts.consumeToken(confirm_token!))) throw new Error("add_cocs refused: token already used");
      const snap = await store.exportSnapshot(site.id, "before add_cocs");
      const counts = { adds: adds.length, pass: docs.filter((d) => d.verdict === "PASS").length, fail: docs.filter((d) => d.verdict === "FAIL").length, review: docs.filter((d) => d.verdict === "REVIEW").length, via_tool: "add_cocs" };
      let result: unknown;
      try { result = await store.replace(site.id, { ...plan, counts }, `mcp add_cocs ${new Date().toISOString().slice(0, 10)}`, dataHash); }
      catch (e) { await store.logWrite({ tool: "add_cocs", status: "failed", site_id: site.id, site: site.name, planned: counts, snapshot: snap.path, error: e instanceof Error ? e.message : String(e) }); throw e; }
      const log = await store.logWrite({ tool: "add_cocs", status: "ok", site_id: site.id, site: site.name, result, planned: { ...counts, rows: lines }, snapshot: snap.path });
      return { ...summary, written: result, snapshot: snap.path, log };
    },

    /** Add shops (subsections) to a site, e.g. from the client's tenant schedule, flagged COC-required.
     *  Names that already exist on the site (case-insensitive) are skipped, never duplicated. No deletes, no renames. */
    async create_subsections({ site_id, subsections: input, dry_run = true, confirm_token }: { site_id: string; subsections?: unknown; dry_run?: boolean; confirm_token?: string }) {
      const site = await store.fortressSite(site_id);
      const list = parseNewSubsections(input);
      if (!list.length) throw new Error("subsections: give at least one {name, tenant_name, shop_number, meter_serial_number}");
      const subs = await store.subsections(site_id);
      const have = new Set(subs.map((x: Row) => String(x.name).trim().toUpperCase()));
      const existing = list.filter((x) => have.has(x.name.toUpperCase())).map((x) => x.name);
      const todo = list.filter((x) => !have.has(x.name.toUpperCase()));
      const state = sha256(canonical(subs.map((x: Row) => [x.id, String(x.name).trim().toUpperCase()]).sort()));
      const dataHash = sha256(canonical({ create: todo.map((x) => [x.name, x.tenant_name, x.shop_number, x.meter_serial_number]) }));
      const summary = { site: { id: site.id, name: site.name.trim() }, shops_now: subs.length, to_create: todo.length, already_exist: existing, create: todo };
      if (dry_run) {
        return { ...summary, writes_nothing: true, confirm_token: todo.length ? opts.tokens.issue({ siteId: site.id, dataHash, planHash: state }) : null,
          note: todo.length ? "Apply with dry_run=false, the same subsections and this confirm_token within 15 minutes; refused if the site's shops change." : "Nothing to create.", requires: "fortress.write scope and the Admin role" };
      }
      if (!opts.isAdmin) throw new Error("create_subsections refused: requires the Admin role");
      const why = opts.tokens.check(confirm_token, { siteId: site.id, dataHash, planHash: state });
      if (why) throw new Error(`create_subsections refused: ${why}`);
      if (!(await opts.consumeToken(confirm_token!))) throw new Error("create_subsections refused: token already used");
      const snap = await store.exportSnapshot(site.id, "before create_subsections");
      let result: unknown;
      try { result = await store.createSubsections(site.id, todo); }
      catch (e) { await store.logWrite({ tool: "create_subsections", status: "failed", site_id: site.id, site: site.name, planned: { create: todo.length }, snapshot: snap.path, error: e instanceof Error ? e.message : String(e) }); throw e; }
      const log = await store.logWrite({ tool: "create_subsections", status: "ok", site_id: site.id, site: site.name, result, planned: { create: todo }, snapshot: snap.path });
      return { ...summary, written: result, snapshot: snap.path, log };
    },


    /** Step 1 of an MCP COC upload: a short-lived signed URL to PUT the file into the site's COC pool
     *  (the same storage place the app's Site COC upload uses). Nothing is recorded until coc_upload_register. */
    async coc_upload_url({ site_id, file_name, sha256: wantSha, bytes }: { site_id: string; file_name: string; sha256?: string; bytes?: number }) {
      const site = await store.fortressSite(site_id);
      if (!opts.isAdmin) throw new Error("coc_upload_url refused: requires the Admin role");
      const contentType = checkCocUpload(file_name, bytes);
      if (wantSha != null && !/^[0-9a-f]{64}$/i.test(wantSha)) throw new Error("sha256: give the file's hex SHA-256");
      const path = poolObjectPath(site.id, file_name);
      const signed = must(await sb.storage.from("documents").createSignedUploadUrl(path), "storage signed upload") as { signedUrl: string; path: string };
      const upload_token = opts.tokens.issue({ siteId: site.id, dataHash: sha256(canonical({ path, file_name, sha256: wantSha?.toLowerCase() ?? null, bytes: bytes ?? null })), planHash: "coc_upload" });
      return {
        site: { id: site.id, name: site.name.trim() }, file_name, path, content_type: contentType,
        detected: poolDetection(file_name),
        signed_upload_url: signed.signedUrl, method: "PUT",
        curl: `curl -sS --fail -X PUT -H "Content-Type: ${contentType}" -H "x-upsert: false" --data-binary @"<local file>" "${signed.signedUrl}"`,
        upload_token, register_within: "15 minutes",
        next: "PUT the file to signed_upload_url, then call coc_upload_register with the same site_id, file_name, path, sha256/bytes and upload_token (dry_run first).",
      };
    },

    /** Step 2: confirm the uploaded object, add it to the site's COC pool and match it to its shop by the
     *  certificate number in the file name, exactly as the app does (unmatched files go to Exceptions).
     *  Only this file is processed; a match to a June 2026 or superseded row is held. */
    async coc_upload_register({ site_id, file_name, path, sha256: wantSha, bytes, upload_token, dry_run = true, confirm_token }: { site_id: string; file_name: string; path: string; sha256?: string; bytes?: number; upload_token: string; dry_run?: boolean; confirm_token?: string }) {
      const site = await store.fortressSite(site_id);
      checkCocUpload(file_name, bytes);
      if (!isPoolPathOf(site.id, path)) throw new Error("path: not a COC pool path of this site (use the path coc_upload_url returned)");
      const bind = { siteId: site.id, dataHash: sha256(canonical({ path, file_name, sha256: wantSha?.toLowerCase() ?? null, bytes: bytes ?? null })), planHash: "coc_upload" };
      const why0 = opts.tokens.check(upload_token, bind);
      if (why0) throw new Error(`coc_upload_register refused: upload_token ${why0}`);

      // The object must exist, with the declared size/hash.
      const dir = path.slice(0, path.lastIndexOf("/")), base = path.slice(path.lastIndexOf("/") + 1);
      const listed = (must(await sb.storage.from("documents").list(dir, { search: base, limit: 10 }), "storage list") as Row[]).find((o) => o.name === base);
      if (!listed) throw new Error("coc_upload_register refused: the file is not in storage yet — PUT it to the signed URL first");
      const size = Number(listed.metadata?.size ?? listed.metadata?.contentLength ?? NaN);
      if (bytes != null && Number.isFinite(size) && size !== bytes) throw new Error(`coc_upload_register refused: stored size ${size} differs from bytes ${bytes}`);
      if (wantSha) {
        const blob = must(await sb.storage.from("documents").download(path), "storage download") as Blob;
        const got = createHash("sha256").update(Buffer.from(await blob.arrayBuffer())).digest("hex");
        if (got !== wantSha.toLowerCase()) throw new Error("coc_upload_register refused: stored file's sha256 differs from the declared sha256");
      }
      const fileUrl = sb.storage.from("documents").getPublicUrl(path).data.publicUrl;
      const already = must(await sb.from("coc_file_pool").select("id, status").eq("site_id", site.id).eq("file_url", fileUrl).limit(1), "coc_file_pool") as Row[];
      if (already.length) throw new Error(`coc_upload_register refused: this file is already registered (pool row ${already[0].id}, ${already[0].status})`);

      // Predict where it lands with the app's own matching rule.
      const det = poolDetection(file_name);
      const [certs, batches, subs] = await Promise.all([
        all((f, t) => sb.from("coc_certificates").select("id, cert_no_norm, subsection_id, import_batch_id, review_status").eq("site_id", site.id).is("superseded_at", null).order("id").range(f, t), "coc_certificates"),
        store.batches(site.id), store.subsections(site.id),
      ]);
      const juneBatch = new Set(batches.filter((b: Row) => isJune2026(b.created_at)).map((b: Row) => b.id));
      const [plan] = planPoolAssignment([{ id: "new", detected_cert_no: det.detected_cert_no, detected_kind: det.detected_kind }], certs as never);
      const matched = plan.certId ? certs.find((c) => c.id === plan.certId) : null;
      const juneHit = plan.outcome === "assigned" && certs.some((c) => c.cert_no_norm === matched?.cert_no_norm && c.subsection_id === plan.subsectionId && juneBatch.has(c.import_batch_id));
      const shopName = new Map(subs.map((x: Row) => [x.id, x.name]));
      const outcome = juneHit ? "held_june_2026_row" : plan.outcome;
      const prediction = { detected_cert_no: det.detected_cert_no, detected_kind: det.detected_kind, outcome,
        shop: plan.subsectionId ? { id: plan.subsectionId, name: shopName.get(plan.subsectionId) ?? null } : null,
        candidate_shops: (plan.candidateSubsectionIds ?? []).map((id) => ({ id, name: shopName.get(id) ?? null })) };
      const summary = { site: { id: site.id, name: site.name.trim() }, file_name, path, stored_bytes: Number.isFinite(size) ? size : null, prediction,
        lands_in: outcome === "assigned" ? "the shop's COC documents (01 COC), linked to its certificate row" : "the site's COC pool Exceptions queue (assign it in the app)" };
      const regHash = sha256(canonical({ path, fileUrl, outcome, sub: plan.subsectionId ?? null }));
      if (dry_run) return { ...summary, writes_nothing: true, confirm_token: opts.tokens.issue({ siteId: site.id, dataHash: regHash, planHash: "coc_upload_register" }), requires: "fortress.write scope and the Admin role" };

      if (!opts.isAdmin) throw new Error("coc_upload_register refused: requires the Admin role");
      if (!opts.userId) throw new Error("coc_upload_register refused: no user id on this server");
      const why = opts.tokens.check(confirm_token, { siteId: site.id, dataHash: regHash, planHash: "coc_upload_register" });
      if (why) throw new Error(`coc_upload_register refused: ${why}`);
      if (!(await opts.consumeToken(confirm_token!))) throw new Error("coc_upload_register refused: token already used");
      const row = must(await sb.from("coc_file_pool").insert({
        site_id: site.id, file_name, file_url: fileUrl, file_size: Number.isFinite(size) ? size : (bytes ?? null),
        ...det, uploaded_by: opts.userId,
      }).select("id, file_name, file_url, file_size, detected_cert_no, detected_kind").single(), "coc_file_pool insert") as Row;
      let error: string | null = null;
      try {
        if (outcome === "assigned" && plan.subsectionId) {
          await assignPoolFile(site.id, row as never, plan.subsectionId, det.detected_kind === "eval" ? "eval" : "coc", { client: sb, userId: opts.userId });
        } else {
          must(await sb.from("coc_file_pool").update({ reason: outcome, candidate_ids: plan.candidateSubsectionIds ?? [] }).eq("id", row.id).select("id"), "coc_file_pool reason");
        }
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        await sb.from("coc_file_pool").update({ reason: "assign_failed", candidate_ids: [] }).eq("id", row.id);
      }
      const after = must(await sb.from("coc_file_pool").select("id, status, reason, assigned_subsection_id, assigned_document_id").eq("id", row.id).single(), "coc_file_pool") as Row;
      const log = await store.logWrite({ tool: "coc_upload_register", status: error ? "failed" : "ok", site_id: site.id, site: site.name, planned: { file_name, path, outcome, shop: summary.prediction.shop }, result: after, error });
      if (error) throw new Error(`coc_upload_register: file pooled (row ${row.id}) but assignment failed: ${error}`);
      return { ...summary, written: after, log };
    },

    /** Link live certificate rows that have no shop to a shop (schedule, shop number, or a clear name match). June 2026 rows are held. */
    async link_unlinked_cocs({ site_id, dry_run = true, confirm_token, exclude = [], assign: manualInput }: { site_id: string; dry_run?: boolean; confirm_token?: string; exclude?: string[]; assign?: unknown }) {
      const site = await store.fortressSite(site_id);
      const manual = parseAssignments(manualInput);
      const [rows, subs, batches, coc] = await Promise.all([
        store.certificates(site_id, "id, subsection_id, cert_no, cert_no_norm, shop_no_raw, source_file, db_name, location, review_status, superseded_at, import_batch_id, notes"),
        store.subsections(site_id), store.batches(site_id), loadSiteCocData(site_id, sb),
      ]);
      const juneBatch = new Set(batches.filter((b: Row) => isJune2026(b.created_at)).map((b: Row) => b.id));
      const live = rows.filter((r: Row) => !r.subsection_id && !r.superseded_at && r.review_status !== "rejected");
      const held = live.filter((r: Row) => juneBatch.has(r.import_batch_id)).map((r: Row) => ({ id: r.id, cert_no: r.cert_no, why: "June 2026 row (read-only)" }));
      const todo = live.filter((r: Row) => !juneBatch.has(r.import_batch_id));
      const auto: LinkDecision[] = planCertLinks(todo as any, subs as any, coc.schedule as any, { siteName: site.name, siteAddress: (site as Row).address ?? null });
      // Manual assignments (a reviewer matched the certificate to a shop, e.g. from the tenant schedule) replace the
      // automatic decision for that row. Only live, unlinked, non-June rows of this site, and shops of this site.
      const todoIds = new Set(todo.map((r: Row) => r.id));
      const subName = new Map<string, string>(subs.map((x: Row) => [String(x.id), String(x.name)] as [string, string]));
      const manualById = new Map<string, Assignment>();
      for (const a of manual) {
        if (!subName.has(a.subsection_id)) throw new Error(`assign ${a.id}: subsection ${a.subsection_id} is not a shop of this site`);
        if (!todoIds.has(a.id)) {
          const r = rows.find((x: Row) => x.id === a.id);
          held.push({ id: a.id, cert_no: r?.cert_no ?? null, why: !r ? "not a certificate row of this site" : r.subsection_id ? "already linked to a shop" : r.superseded_at || r.review_status === "rejected" ? "not a live row" : "June 2026 row (read-only)" });
          continue;
        }
        manualById.set(a.id, a);
      }
      const plan: LinkDecision[] = auto.map((d) => {
        const m = manualById.get(d.id);
        return m ? { id: d.id, cert_no: d.cert_no, outcome: "assign" as const, method: "manual" as const, subsection_id: m.subsection_id, shop: subName.get(m.subsection_id), query: m.note } : d;
      });
      const skip = new Set((exclude ?? []).map((x) => String(x).trim()).filter(Boolean));
      const excluded = plan.filter((d) => d.outcome === "assign" && skip.has(d.id));
      const assign = plan.filter((d) => d.outcome === "assign" && !skip.has(d.id));
      const review = plan.filter((d) => d.outcome === "review");
      const unmatched = plan.filter((d) => d.outcome === "unmatched");
      const linkMap = new Map(assign.map((d) => [d.id, d.subsection_id!]));
      const state = sha256(canonical(rows.map((r: Row) => [r.id, r.subsection_id, r.superseded_at]).sort()));
      const dataHash = sha256(canonical({ links: assign.map((d) => [d.id, d.subsection_id]).sort() }));
      const before = cocCounts(buildSiteCocModel({ ...coc, siteId: site_id, siteName: site.name }));
      const after = cocCounts(buildSiteCocModel({ ...coc, siteId: site_id, siteName: site.name,
        certificates: coc.certificates.map((r) => linkMap.has(r.id) ? { ...r, subsection_id: linkMap.get(r.id)! } : r) }));
      const byMethod = { schedule: assign.filter((d) => d.method === "schedule").length, shop_no: assign.filter((d) => d.method === "shop_no").length, name: assign.filter((d) => d.method === "name").length, manual: assign.filter((d) => d.method === "manual").length };
      const summary = { site: { id: site.id, name: site.name.trim() }, unlinked: live.length, to_link: assign.length, by_method: byMethod, excluded_by_caller: excluded.length, needs_review: review.length, unmatched: unmatched.length, held, before, after };
      if (dry_run) {
        return { ...summary, writes_nothing: true, links: assign, review: review.slice(0, 150),
          shops: subs.map((x: Row) => ({ subsection_id: x.id, name: x.name, tenant: x.tenant_name ?? null, shop_number: x.shop_number ?? null, coc_required: x.is_coc_required === true })), unmatched_rows: unmatched.slice(0, 150).map((d) => ({ id: d.id, cert_no: d.cert_no, query: d.query, candidates: d.candidates })),
          confirm_token: assign.length ? opts.tokens.issue({ siteId: site.id, dataHash, planHash: state }) : null,
          note: assign.length ? "Apply with dry_run=false and this confirm_token within 15 minutes; refused if the site's COC rows change. Only the 'links' are written; 'review' and 'unmatched' are left for a person." : "Nothing can be linked with confidence.",
          requires: "fortress.write scope and the Admin role" };
      }
      if (!opts.isAdmin) throw new Error("link refused: requires the Admin role");
      const why = opts.tokens.check(confirm_token, { siteId: site.id, dataHash, planHash: state });
      if (why) throw new Error(`link refused: ${why}`);
      if (!(await opts.consumeToken(confirm_token!))) throw new Error("link refused: token already used");
      const snap = await store.exportSnapshot(site.id, "before link_unlinked_cocs");
      const stamp = new Date().toISOString().slice(0, 10);
      const noteFor = (d: LinkDecision, prev: unknown) => [String(prev ?? "").trim(), `Shop assigned ${stamp} by mcp link_unlinked_cocs (${d.method}${d.score !== undefined && d.method === "name" ? ` ${d.score}` : ""}${d.query ? `: ${d.query}` : ""})`].filter(Boolean).join(" | ");
      const prevNote = new Map(todo.map((r: Row) => [r.id, r.notes]));
      let result: unknown;
      try { result = await store.linkCertificates(site.id, assign.map((d) => ({ id: d.id, subsection_id: d.subsection_id!, note: noteFor(d, prevNote.get(d.id)) }))); }
      catch (e) { await store.logWrite({ tool: "link_unlinked_cocs", status: "failed", site_id: site.id, site: site.name, planned: { links: assign.length }, snapshot: snap.path, error: e instanceof Error ? e.message : String(e) }); throw e; }
      const log = await store.logWrite({ tool: "link_unlinked_cocs", status: "ok", site_id: site.id, site: site.name, result, planned: { links: assign.map((d) => [d.id, d.subsection_id, d.method]) }, snapshot: snap.path });
      return { ...summary, written: result, snapshot: snap.path, log };
    },

    /** Clients the caller can see, with site counts. Read-only. */
    async list_clients() {
      const [clients, sites] = await Promise.all([
        store.listClients() as Promise<Row[]>,
        all((f, t) => sb.from("sites").select("id, client_id").order("id").range(f, t), "sites"),
      ]);
      const n = new Map<string, number>();
      for (const s of sites) n.set(s.client_id, (n.get(s.client_id) ?? 0) + 1);
      return {
        clients: clients.map((c) => ({ id: c.id, name: c.name, company_name: c.company_name ?? null, sites: n.get(c.id) ?? 0, access: c.id === store.client.id ? "all tools" : "read-only" })),
        note: `Only ${store.client.name} sites take the COC, verdict, portal and write tools. Sites of other clients are read-only: list_client_sites, get_site_meters, list_site_reports, get_report.`,
      };
    },

    /** Sites of one client the caller can see, named by id or by (part of) its name. Read-only. */
    async list_client_sites({ client, filter }: { client: string; filter?: string }) {
      const want = String(client ?? "").trim();
      if (!want) throw new Error("client: give a client name (or part of it) or a clients.id; list_clients lists them");
      const clients = (await store.listClients()) as Row[];
      const matched = clients.filter((c) => c.id === want || loose(c.name).includes(loose(want)) || loose(c.company_name).includes(loose(want)));
      if (!matched.length) throw new Error(`no client matches "${want}" (clients you can see: ${clients.map((c) => c.name).join(", ") || "none"})`);
      const found = (await Promise.all(chunks(matched.map((c) => c.id)).map((c) => all((f, t) => sb.from("sites")
        .select("id, name, address, client_id, site_type, supply_authority, nominated_max_demand").in("client_id", c).order("name").range(f, t), "sites")))).flat();
      const sites = filter?.trim() ? found.filter((s) => loose(s.name).includes(loose(filter))) : found;
      const ids = sites.map((s) => s.id);
      const [subs, inspections] = await Promise.all([
        Promise.all(chunks(ids).map((c) => all((f, t) => sb.from("subsections").select("site_id, meter_serial_number").in("site_id", c).is("deleted_at", null).order("id").range(f, t), "subsections"))).then((x) => x.flat()),
        Promise.all(chunks(ids).map((c) => all((f, t) => sb.from("inspections").select("site_id").in("site_id", c).is("deleted_at", null).order("id").range(f, t), "inspections"))).then((x) => x.flat()),
      ]);
      const count = (rows: Row[], id: string, f: (r: Row) => boolean = () => true) => rows.filter((r) => r.site_id === id && f(r)).length;
      const clientName = new Map(matched.map((c) => [c.id, c.name]));
      return {
        clients: matched.map((c) => ({ id: c.id, name: c.name, access: c.id === store.client.id ? "all tools" : "read-only" })),
        sites: sites.map((s) => ({
          id: s.id, name: String(s.name).trim(), address: s.address ?? null, client: clientName.get(s.client_id) ?? null,
          site_type: s.site_type ?? null, supply_authority: s.supply_authority ?? null, nominated_max_demand: s.nominated_max_demand ?? null,
          shops: count(subs, s.id), shops_with_meter_number: count(subs, s.id, (r) => !!meterKey(text(r.meter_serial_number))), inspections: count(inspections, s.id),
        })),
        note: "Read-only. get_site_meters(site_id) gives a site's meter numbers; list_site_reports(site_id) its saved reports.",
      };
    },

    /**
     * Meter numbers recorded for a site: on each shop/board (subsection), on each meter row of each
     * inspection (json_data.tenants, the same rows the Asset Verification tab reads) and in the imported
     * asset register. Any site the caller can see; read-only.
     */
    async get_site_meters({ site_id }: { site_id: string }) {
      const site = await store.readableSite(site_id);
      const [detail, client, subs, inspections, assets] = await Promise.all([
        sb.from("sites").select("site_type, supply_authority, nominated_max_demand").eq("id", site.id).maybeSingle(),
        sb.from("clients").select("id, name").eq("id", site.client_id).maybeSingle(),
        all((f, t) => sb.from("subsections").select("id, name, tenant_name, shop_number, category, meter_serial_number, ct_ratio, metering_status, updated_at")
          .eq("site_id", site.id).is("deleted_at", null).order("id").range(f, t), "subsections"),
        all((f, t) => sb.from("inspections").select("id, title, subsection_id, inspection_date, status, inspector_name, json_data, updated_at")
          .eq("site_id", site.id).is("deleted_at", null).not("json_data", "is", null).order("created_at", { ascending: false }).range(f, t), "inspections"),
        all((f, t) => sb.from("site_assets").select("id, asset_category, premises_id, trade_as, tag, meter_serial_number, old_meter_serial_number, meter_type, ct_ratio, breaker_size, comments, updated_at")
          .eq("site_id", site.id).order("id").range(f, t), "site_assets"),
      ]);
      const d = (must(detail, "sites") ?? {}) as Row;
      const c = must(client, "clients") as Row | null;
      const boardName = new Map(subs.map((s) => [s.id, s.name]));
      const inspectionMeters = inspections.flatMap((i) => {
        const tenants = (i.json_data as Row | null)?.tenants;
        return (Array.isArray(tenants) ? tenants : []).filter((t: unknown) => t && typeof t === "object").map((t: Row) => ({
          inspection_id: i.id, inspection: i.title, inspection_date: i.inspection_date ?? null, inspector: i.inspector_name ?? null,
          board: i.subsection_id ? boardName.get(i.subsection_id) ?? null : null,
          shop_name: text(t.shopName), shop_number: text(t.shopNumber), meter_serial_number: text(t.meterSerialNumber),
          usable_serial: !!meterKey(text(t.meterSerialNumber)), ct_size_and_ratio: text(t.ctSizeAndRatio), breaker_size: text(t.breakerSize), has_meter_photo: !!t.meterImage,
        }));
      });
      const meters = assets.filter((a) => a.asset_category === "electrical_meter");
      // Distinct serials by the app's own match key, with where each was recorded.
      const where = new Map<string, Set<string>>();
      const note = (serial: unknown, source: string) => {
        const k = meterKey(text(serial));
        if (k) where.set(k, (where.get(k) ?? new Set<string>()).add(source));
      };
      for (const s of subs) note(s.meter_serial_number, "shop");
      for (const m of inspectionMeters) note(m.meter_serial_number, "inspection");
      for (const a of meters) { note(a.meter_serial_number, "register"); note(a.old_meter_serial_number, "register_old"); }
      const latest = [...subs, ...inspections, ...assets].map((r) => r.updated_at).filter(Boolean).sort().pop() ?? null;
      return {
        site: {
          id: site.id, name: String(site.name).trim(), address: site.address ?? null, client: c ? { id: c.id, name: c.name } : { id: site.client_id, name: null },
          site_type: d.site_type ?? null, supply_authority: d.supply_authority ?? null, nominated_max_demand: d.nominated_max_demand ?? null,
        },
        read_only: site.client_id !== store.client.id,
        counts: {
          shops: subs.length, shops_with_meter_number: subs.filter((s) => !!meterKey(text(s.meter_serial_number))).length,
          inspections_with_data: inspections.length, inspection_meter_rows: inspectionMeters.length, inspection_meter_rows_with_number: inspectionMeters.filter((m) => m.usable_serial).length,
          register_meters: meters.length, register_rows_other_categories: assets.length - meters.length, distinct_meter_numbers: where.size,
        },
        shops: subs.map((s) => ({
          subsection_id: s.id, name: s.name, tenant: s.tenant_name ?? null, shop_number: s.shop_number ?? null, category: s.category ?? null,
          meter_serial_number: text(s.meter_serial_number), ct_ratio: text(s.ct_ratio), metering_status: s.metering_status ?? null,
        })),
        inspection_meters: inspectionMeters,
        asset_register: meters.map((a) => ({
          premises_id: a.premises_id, trade_as: a.trade_as ?? null, tag: a.tag ?? null, meter_serial_number: text(a.meter_serial_number),
          old_meter_serial_number: text(a.old_meter_serial_number), meter_type: a.meter_type ?? null, ct_ratio: text(a.ct_ratio), breaker_size: text(a.breaker_size), comments: a.comments ?? null,
        })),
        distinct_meter_numbers: [...where.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([serial, sources]) => ({ serial, recorded_in: [...sources].sort() })),
        data_as_of: { read_at: new Date().toISOString(), latest_update: latest },
        note: "usable_serial is the app's own test (a value with digits that is not a placeholder). distinct_meter_numbers uses the app's match key: the first run of 6 or more digits, else the normalised value. Deleted shops and deleted inspections are left out.",
      };
    },

    async list_fortress_sites() {
      const sites = await all((f, t) => sb.from("sites").select("id, name, address, managing_agency_id, consultant_name, consultant_contact")
        .eq("client_id", store.client.id).order("name").range(f, t), "sites");
      const ids = sites.map((s) => s.id);
      const [client, agencies, subs, certs] = await Promise.all([
        sb.from("clients").select("name, contact_person, email, primary_contact_email").eq("id", store.client.id).maybeSingle(),
        sb.from("managing_agencies").select("id, name").in("id", [...new Set(sites.map((s) => s.managing_agency_id).filter(Boolean))]),
        Promise.all(chunks(ids).map((c) => all((f, t) => sb.from("subsections").select("site_id").in("site_id", c).is("deleted_at", null).order("id").range(f, t), "subsections"))).then((x) => x.flat()),
        Promise.all(chunks(ids).map((c) => all((f, t) => sb.from("coc_certificates").select("site_id, superseded_at").in("site_id", c).order("id").range(f, t), "coc_certificates"))).then((x) => x.flat()),
      ]);
      const agency = new Map((must(agencies, "managing_agencies") ?? []).map((a: Row) => [a.id, a.name]));
      const count = (rows: Row[], id: string, f: (r: Row) => boolean = () => true) => rows.filter((r) => r.site_id === id && f(r)).length;
      const c = must(client, "clients") as Row | null;
      const emails = [...new Set([c?.email, c?.primary_contact_email].filter((e): e is string => typeof e === "string" && e.includes("@")))];
      return {
        client: { name: store.client.name, contact_person: c?.contact_person ?? null, contact_emails: emails },
        sites: sites.map((s) => ({
          id: s.id, name: s.name.trim(), address: s.address,
          managing_agent: s.managing_agency_id ? agency.get(s.managing_agency_id) ?? null : null,
          contact_emails: typeof s.consultant_contact === "string" && s.consultant_contact.includes("@") ? [s.consultant_contact] : [],
          coc_rows: count(certs, s.id), coc_rows_live: count(certs, s.id, (r) => !r.superseded_at), shops: count(subs, s.id),
        })),
        note: "contact_emails lists only what is stored: the Fortress client record and, per site, an email in consultant_contact.",
      };
    },

    async get_site_kpis({ site_id }: { site_id: string }) {
      const site = await store.fortressSite(site_id);
      const [subs, assets, inspections, coc] = await Promise.all([
        subsections(site_id),
        all((f, t) => sb.from("site_assets").select("*").eq("site_id", site_id).order("id").range(f, t), "site_assets"),
        all((f, t) => sb.from("inspections").select("id, title, subsection_id, json_data, updated_at").eq("site_id", site_id).not("json_data", "is", null).order("created_at", { ascending: false }).range(f, t), "inspections"),
        loadSiteCocData(site_id, sb),
      ]);
      const subIds = subs.map((s) => s.id);
      const snags = (await Promise.all(chunks(subIds).map((c) => all((f, t) => sb.from("snags").select("id, subsection_id, title, description, status, risk_level, created_at, updated_at")
        .in("subsection_id", c).is("deleted_at", null).order("id").range(f, t), "snags")))).flat();
      // Asset register: the same reconciliation as the Asset Verification tab and report.
      const shops = subs as unknown as SiteShop[];
      const electrical = (assets as unknown as AssetForComparison[]).filter((a) => a.asset_category === "electrical_meter");
      const results = buildComparisonResults(electrical, buildInspectionMeterMatches(inspections as unknown as InspectionRecord[], shops), shops);
      const stats = summarizeResults(results);
      const extra = findUnregisteredMeters(buildInspectionMeterRows(inspections as unknown as InspectionRecord[], shops), results);
      const shopName = new Map(subs.map((s) => [s.id, s.name]));
      const open = snags.filter((s) => isSnagOpen(s.status));
      const bySeverity: Record<string, { shop: string | null; title: string; text: string | null; status: string }[]> = {};
      for (const s of open) (bySeverity[s.risk_level ?? "unrated"] ??= []).push({ shop: shopName.get(s.subsection_id) ?? null, title: s.title, text: s.description ?? null, status: s.status });
      const model = buildSiteCocModel({ ...coc, siteId: site_id, siteName: site.name });
      const latest = [...subs, ...assets, ...inspections, ...snags, ...coc.certificates as Row[]].map((r) => r.updated_at).filter(Boolean).sort().pop() ?? null;
      return {
        site: { id: site.id, name: site.name.trim() },
        subsections: { total: subs.length, coc_required: subs.filter((s) => s.is_coc_required).length },
        asset_register: {
          total: stats.total, verified: stats.verified, verified_no_discrepancy: stats.verifiedNoDiscrepancy,
          discrepancies: stats.discrepancies, not_found: stats.unverified, extra_on_site: extra.length,
          electrical_meters_only: true,
        },
        coc: cocCounts(model),
        open_snags: { total: open.length, by_severity: Object.fromEntries(Object.entries(bySeverity).map(([k, v]) => [k, { count: v.length, snags: v }])) },
        data_as_of: { read_at: new Date().toISOString(), latest_update: latest },
      };
    },

    async get_site_coc_detail({ site_id }: { site_id: string }) {
      const site = await store.fortressSite(site_id);
      const coc = await loadSiteCocData(site_id, sb);
      const model = buildSiteCocModel({ ...coc, siteId: site_id, siteName: site.name });
      // Raw rows (not the model's translated ones) so verdict_alt and the delivered rule results show.
      const raw = (await store.certificates(site_id, "id, subsection_id, cert_no, cert_type, verdict, proposed_verdict, proposed_verdict_alt, review_status, rules, rule_results, superseded_at, signed_off_at"))
        .filter((r: Row) => !r.superseded_at && ["final", "signed_off", "proposed"].includes(r.review_status));
      const failing = (r: Row) => r.review_status === "proposed"
        ? Object.entries(judgementRules(r.rule_results as RuleResult[] | null)).filter(([, v]) => String(v).toUpperCase() === "FAIL").map(([k]) => k)
        : Object.entries((r.rules ?? {}) as Record<string, string>).filter(([, v]) => String(v).toUpperCase() === "FAIL").map(([k]) => k);
      const cert = (r: Row) => ({
        id: r.id, cert_no: r.cert_no, type: r.cert_type, review_status: r.review_status,
        verdict: r.verdict, verdict_alt: r.proposed_verdict_alt, proposed_verdict_strict: r.proposed_verdict,
        report_kind: r.review_status === "proposed" ? verdictKind(r.proposed_verdict_alt ?? r.proposed_verdict ?? "", judgementRules(r.rule_results)) : verdictKind(r.verdict, r.rules),
        failing_rules: failing(r), signed_off_at: r.signed_off_at,
      });
      const bySub = new Map<string, Row[]>();
      for (const r of raw) if (r.subsection_id) bySub.set(r.subsection_id, [...(bySub.get(r.subsection_id) ?? []), r]);
      return {
        site: { id: site.id, name: site.name.trim() },
        counts: cocCounts(model),
        shops: model.tenants.map((t) => ({
          shop: t.name, tenant: t.tenantName, subsection_id: t.subsectionId,
          status: t.noCoc ? "no_coc" : t.coverage.verdictKind, awaiting_sign_off: t.awaitingSignOff,
          certificates: (bySub.get(t.subsectionId) ?? []).map(cert), actions: t.actions,
        })),
        not_coc_required_shops_with_certs: [...bySub.keys()].filter((id) => !model.tenants.some((t) => t.subsectionId === id)).length,
        certificates_without_shop: raw.filter((r: Row) => !r.subsection_id).length,
        note: "status uses the Site COC Report's rule: any FAIL rule makes a certificate failed; shops with only proposed rows show their proposed judgement verdict and awaiting_sign_off = true.",
      };
    },

    async list_site_reports({ site_id }: { site_id: string }) {
      await store.readableSite(site_id);
      const subs = await subsections(site_id);
      const shopName = new Map(subs.map((s) => [s.id, s.name]));
      const [siteDocs, subDocs] = await Promise.all([
        all((f, t) => sb.from("site_documents").select("id, category, file_name, file_size, created_at").eq("site_id", site_id).in("category", Object.keys(REPORT_CATEGORIES)).order("created_at", { ascending: false }).range(f, t), "site_documents"),
        Promise.all(chunks(subs.map((s) => s.id)).map((c) => all((f, t) => sb.from("subsection_documents").select("id, subsection_id, file_name, file_size, uploaded_at, source_inspection_id, document_categories(name)")
          .in("subsection_id", c).order("id").range(f, t), "subsection_documents"))).then((x) => x.flat()),
      ]);
      const inspectionReports = subDocs.filter((d) => d.source_inspection_id || (d.document_categories as Row | null)?.name === "Inspection Reports");
      return {
        reports: [
          ...siteDocs.map((d) => ({ file_id: `site_documents:${d.id}`, kind: REPORT_CATEGORIES[d.category] ?? "other", category: d.category, file_name: d.file_name, bytes: d.file_size, created_at: d.created_at })),
          ...inspectionReports.map((d) => ({ file_id: `subsection_documents:${d.id}`, kind: "inspection", category: "Inspection Reports", shop: shopName.get(d.subsection_id) ?? null, file_name: d.file_name, bytes: d.file_size, created_at: d.uploaded_at })),
        ].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))),
      };
    },

    async get_report({ file_id }: { file_id: string }) {
      const [table, id] = file_id.includes(":") ? file_id.split(":") : ["", file_id];
      let doc: Row | null = null, siteId: string | null = null;
      if (table !== "subsection_documents") {
        doc = must(await sb.from("site_documents").select("id, site_id, file_name, file_url, category").eq("id", id).maybeSingle(), "site_documents");
        siteId = doc?.site_id ?? null;
      }
      if (!doc && table !== "site_documents") {
        doc = must(await sb.from("subsection_documents").select("id, subsection_id, file_name, file_url, subsections(site_id)").eq("id", id).maybeSingle(), "subsection_documents");
        siteId = (doc?.subsections as Row | null)?.site_id ?? null;
      }
      if (!doc || !siteId) throw new Error(`report ${file_id} not found (or not visible to you)`);
      await store.readableSite(siteId);
      const path = storagePathFromUrl(doc.file_url);
      if (!path) throw new Error(`report ${file_id} is not a stored file`);
      const signed = must(await sb.storage.from("documents").createSignedUrl(path, 15 * 60), "storage") as { signedUrl: string };
      const blob = must(await sb.storage.from("documents").download(path), "storage download") as Blob;
      let text: string | null = null, pages: number | null = null, textError: string | null = null;
      try {
        const pdf = await getDocumentProxy(new Uint8Array(await blob.arrayBuffer()));
        const r = await extractText(pdf, { mergePages: true });
        text = r.text as string; pages = r.totalPages;
      } catch (e) { textError = e instanceof Error ? e.message : String(e); }
      return { file_id, file_name: doc.file_name, signed_url: signed.signedUrl, signed_url_expires_in_s: 900, pages, text, text_error: textError };
    },

    /** Same rules as the 27 Oct 2026 judgement run; conflicts, June 2026 links and other-shop links are held. */
    async sign_off_verdicts({ site_id, policy = "judgement", dry_run = true, confirm_token, override_older_finals = false, supersede_june = false, own_shop_only = false }: { site_id: string; policy?: string; dry_run?: boolean; confirm_token?: string; override_older_finals?: boolean; supersede_june?: boolean; own_shop_only?: boolean }) {
      // own_shop_only (ruling 2 Nov 2026, Mayville): one COC covers several shops, so a row is signed
      // against its own shop only — its linked older rows on OTHER shops are dropped from its
      // supersedes_ids before signing and stay live, untouched.
      // supersede_june (site-scoped opt-in, ruling 2 Nov 2026 for Mayville): an October row may supersede a
      // linked June 2026 row. The June row's content is never changed; it only gets superseded_at. June
      // proposals themselves stay held. Only via the one-by-one path, so override_older_finals is implied.
      if (supersede_june) override_older_finals = true;
      if (policy !== "judgement") throw new Error(`policy "${policy}" is not supported; only "judgement" (final verdict = verdict_alt)`);
      const site = await store.fortressSite(site_id);
      const [rows, batches] = await Promise.all([
        store.certificates(site_id, "id, subsection_id, cert_no, review_status, verdict, proposed_verdict_alt, rule_results, superseded_at, signed_off_at, supersedes_ids, import_batch_id, coc_document_id"),
        store.batches(site_id),
      ]);
      const juneBatch = new Set(batches.filter((b: Row) => isJune2026(b.created_at)).map((b: Row) => b.id));
      const june = (r: Row) => juneBatch.has(r.import_batch_id);
      const byId = new Map(rows.map((r: Row) => [r.id, r]));
      const ids: string[] = [], sup = new Set<string>();
      const narrow: { id: string; keep: string[] }[] = [];
      const held: { id: string; cert_no: string | null; why: string }[] = [];
      for (const p of rows.filter((r: Row) => !r.superseded_at && r.review_status === "proposed" && !r.signed_off_at)) {
        if (june(p)) { held.push({ id: p.id, cert_no: p.cert_no, why: "June 2026 row (read-only)" }); continue; }
        if (!String(p.proposed_verdict_alt ?? "").trim()) { held.push({ id: p.id, cert_no: p.cert_no, why: "no verdict_alt" }); continue; }
        let linked = (p.supersedes_ids ?? []).map((id: string) => byId.get(id)).filter((l: Row | undefined): l is Row => !!l && !l.superseded_at && !l.signed_off_at);
        if (own_shop_only && linked.some((l: Row) => l.subsection_id && l.subsection_id !== p.subsection_id)) {
          linked = linked.filter((l: Row) => !l.subsection_id || l.subsection_id === p.subsection_id);
          const keepSet = new Set(linked.map((l: Row) => l.id));
          narrow.push({ id: p.id, keep: (p.supersedes_ids ?? []).filter((x: string) => keepSet.has(x) || !byId.get(x) || byId.get(x)!.superseded_at || byId.get(x)!.signed_off_at) });
        }
        if (!override_older_finals && linked.some((l: Row) => cls(l.verdict) && cls(l.verdict) !== cls(p.proposed_verdict_alt))) { held.push({ id: p.id, cert_no: p.cert_no, why: "an older final verdict differs (not overwritten; override_older_finals=true lets the October judgement win)" }); continue; }
        if (!supersede_june && linked.some(june)) { held.push({ id: p.id, cert_no: p.cert_no, why: "would supersede a June 2026 row" }); continue; }
        if (linked.some((l: Row) => l.subsection_id && l.subsection_id !== p.subsection_id)) { held.push({ id: p.id, cert_no: p.cert_no, why: "would supersede an older row on a different shop" }); continue; }
        ids.push(p.id); for (const l of linked) sup.add(l.id);
      }
      ids.sort();
      const state = sha256(canonical(rows.map((r: Row) => [r.id, r.review_status, r.verdict, r.proposed_verdict_alt, r.superseded_at, r.signed_off_at, r.supersedes_ids]).sort()));
      const dataHash = sha256(canonical({ policy, ids, override_older_finals, supersede_june, own_shop_only, narrow }));

      // Before/after shop counts with the Site COC Report model.
      const coc = await loadSiteCocData(site_id, sb);
      const before = cocCounts(buildSiteCocModel({ ...coc, siteId: site_id, siteName: site.name }));
      const signedSet = new Set(ids);
      const signedRows = (coc.proposedCertificates ?? []).filter((r) => signedSet.has(r.id));
      const after = cocCounts(buildSiteCocModel({
        ...coc, siteId: site_id, siteName: site.name,
        certificates: [...coc.certificates.filter((r) => !sup.has(r.id)), ...signedRows],
        proposedCertificates: (coc.proposedCertificates ?? []).filter((r) => !signedSet.has(r.id)),
      }));
      const heldCounts = held.reduce<Record<string, number>>((m, h) => ((m[h.why] = (m[h.why] ?? 0) + 1), m), {});
      const summary = { site: { id: site.id, name: site.name.trim() }, policy, override_older_finals, supersede_june, own_shop_only, narrowed: narrow.length, to_sign: ids.length, would_supersede: sup.size, held: heldCounts, before, after };

      if (dry_run) {
        return {
          ...summary, writes_nothing: true, held_rows: held.slice(0, 50),
          confirm_token: ids.length ? opts.tokens.issue({ siteId: site.id, dataHash, planHash: state }) : null,
          note: ids.length ? "Apply with dry_run=false and this confirm_token within 15 minutes; it is refused if the site's COC rows change." : "Nothing to sign under these rules.",
          requires: "fortress.write scope and the Admin role",
        };
      }
      if (!opts.isAdmin) throw new Error("sign-off refused: requires the Admin role");
      const why = opts.tokens.check(confirm_token, { siteId: site.id, dataHash, planHash: state });
      if (why) throw new Error(`sign-off refused: ${why}`);
      if (!(await opts.consumeToken(confirm_token!))) throw new Error("sign-off refused: token already used");
      const snap = await store.exportSnapshot(site.id, "before sign_off_verdicts (judgement)");
      let result: unknown;
      try {
        for (const n of narrow) await store.narrowSupersedes(site.id, n.id, n.keep);
        result = await store.signOffJudgement(site.id, ids, sup.size, override_older_finals || narrow.length > 0);
      } catch (e) {
        await store.logWrite({ tool: "sign_off_verdicts", status: "failed", site_id: site.id, site: site.name, planned: { ids: ids.length, superseded: sup.size }, snapshot: snap.path, error: e instanceof Error ? e.message : String(e) });
        throw e;
      }
      const log = await store.logWrite({ tool: "sign_off_verdicts", status: "ok", site_id: site.id, site: site.name, result, planned: { ids: ids.length, superseded: sup.size }, snapshot: snap.path });
      return { ...summary, written: result, snapshot: snap.path, log };
    },
  };
}
