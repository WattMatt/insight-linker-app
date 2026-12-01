// Remote MCP endpoint (Streamable HTTP, stateless, JSON responses). Per request: verify the OAuth
// access token, re-check the user is still staff, act as that user on the database (minted JWT), build
// the tool set and audit-log every tool call.
import { createHmac } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { makeTokenKit, sha256 } from "../../../mcp-fortress/src/core.mjs";
import { storeFor } from "../../../mcp-fortress/src/store.mjs";
import { createTools } from "../../../mcp-fortress/src/tools.mjs";
import { verifyAccessToken } from "./oauthCore";
import { resourceOf, wwwAuthenticate } from "./oauthHandlers";
import { createFortressTools, parseSitesFilter, type AuthFacts, type PortalOpts } from "./fortressTools";
import { REPORT_KINDS, regenerateInBrowser, savedSince, type ReportKind } from "./regenerate";
import { cleanEnv, mintUserJwt, originOf, rolesAreStaff, serviceClient, supabaseUrl, userClient, userRoles } from "./serverDeps";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** Audit-safe copy of tool arguments: verdicts.json content and confirm tokens are not stored. */
export function auditArgs(args: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args ?? {})) {
    if (k === "json") { const s = typeof v === "string" ? v : JSON.stringify(v ?? null); out.json = { sha256: sha256(s), bytes: s.length }; }
    else if (k === "confirm_token") out.confirm_token = v ? "[redacted]" : v;
    else out[k] = v;
  }
  return out;
}

/** One-line result summary for the audit log. */
export function summarizeResult(r: unknown): string {
  if (r == null || typeof r !== "object") return String(r).slice(0, 300);
  const o = r as Record<string, unknown>;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    if (Array.isArray(v)) parts.push(`${k}[${v.length}]`);
    else if (v && typeof v === "object") parts.push(`${k}{${Object.keys(v).slice(0, 6).join(",")}}`);
    else if (typeof v === "string") parts.push(`${k}=${v.length > 60 ? `${v.slice(0, 60)}…` : v}`);
    else parts.push(`${k}=${v}`);
    if (parts.join(" ").length > 400) break;
  }
  return parts.join(" ").slice(0, 500);
}

export async function handleMcp(req: Request): Promise<Response> {
  const t0 = Date.now();
  const origin = originOf(req);
  const auth = req.headers.get("authorization") ?? "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : null;
  if (!bearer) return json(401, { error: "unauthorized", error_description: "Bearer token required" }, { "WWW-Authenticate": wwwAuthenticate(origin) });
  const secret = cleanEnv(process.env.MCP_OAUTH_SECRET);
  if (!secret) return json(500, { error: "server_error", error_description: "MCP_OAUTH_SECRET is not configured" });
  const claims = verifyAccessToken(bearer, secret, { issuer: origin, resource: resourceOf(origin) });
  if (!claims) return json(401, { error: "invalid_token", error_description: "token is invalid or expired" }, { "WWW-Authenticate": wwwAuthenticate(origin, "invalid_token") });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed", error_description: "this server is stateless: POST JSON-RPC only" }, { Allow: "POST" });

  const roles = await userRoles(claims.sub);
  if (!rolesAreStaff(roles)) return json(403, { error: "access_denied", error_description: "this account is no longer a WM staff account" });
  const { data: u } = await serviceClient().auth.admin.getUserById(claims.sub);
  if (!u?.user) return json(401, { error: "invalid_token", error_description: "user no longer exists" }, { "WWW-Authenticate": wwwAuthenticate(origin, "invalid_token") });
  const user = { id: u.user.id, email: u.user.email ?? null };
  const scopes = new Set(claims.scope.split(" "));
  const isAdmin = roles.includes("Admin");

  const service = serviceClient();
  const sb = userClient(user.id, user.email, 300);
  const store = await storeFor(sb, user, new URL(supabaseUrl()).host, {
    async saveSnapshot(snap: Record<string, any>) {
      const { data, error } = await service.from("mcp_fortress_snapshots")
        .insert({ site_id: snap.site.id, user_id: user.id, reason: snap.reason, counts: snap.counts, data: snap }).select("id").single();
      if (error) throw new Error(`snapshot not saved, write refused: ${error.message}`);
      return `mcp_fortress_snapshots:${data.id}`;
    },
    async logWrite(entry: Record<string, any>) {
      const { data, error } = await service.from("mcp_audit_log").insert({
        user_id: user.id, user_email: user.email, client_id: claims.client_id, tool: `write:${entry.tool}`,
        args: entry, ok: entry.status === "ok", summary: `${entry.status} ${entry.site ?? ""}`.trim(),
      }).select("id").single();
      if (error) console.error("[mcp] write log failed", error.message);
      return data ? `mcp_audit_log:${data.id}` : null;
    },
  });
  const tokenSecret = createHmac("sha256", secret).update("fortress-confirm-token").digest("hex");
  const tokens = makeTokenKit(tokenSecret);
  const consumeToken = async (t: string) => {
    const { error } = await service.from("mcp_confirm_tokens_used").insert({ token_hash: sha256(t), user_id: user.id, tool: "confirm" });
    if (!error) return true;
    if (error.code === "23505") return false;
    throw new Error(`confirm token check failed: ${error.message}`);
  };
  const base = createTools(store, tokens, { allowJsonPath: false, consumeToken });
  const portal: PortalOpts = {
    origin,
    // Service-role read of auth facts, only for user ids already found on the Fortress client under RLS.
    async authFacts(ids: string[]) {
      const out = new Map<string, AuthFacts>();
      await Promise.all(ids.map(async (id) => {
        const { data } = await service.auth.admin.getUserById(id);
        const a = data?.user;
        if (a) out.set(id, { last_sign_in_at: a.last_sign_in_at ?? null, email_confirmed_at: a.email_confirmed_at ?? null, invited_at: a.invited_at ?? null, created_at: a.created_at ?? null });
      }));
      return out;
    },
    // The app's own invite path, called as the user: the edge function re-checks the Admin role.
    async inviteUser(body: Record<string, unknown>) {
      const res = await fetch(`${supabaseUrl()}/functions/v1/invite-user`, {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: cleanEnv(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) ?? "", Authorization: `Bearer ${mintUserJwt(user.id, user.email, 120)}` },
        body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
      });
      let parsed: unknown = null;
      try { parsed = await res.json(); } catch { parsed = null; }
      return { ok: res.ok, status: res.status, body: parsed };
    },
  };
  const extra = createFortressTools(sb, store, { tokens, consumeToken, isAdmin, userId: user.id, portal });

  const server = new McpServer({ name: "wm-fortress", version: "1.0.0" });
  const tool = (name: string, description: string, inputSchema: z.ZodRawShape, run: (a: any) => Promise<unknown>, o: { write?: boolean; writeWhen?: (a: any) => boolean } = {}) =>
    server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: !o.write && !o.writeWhen, destructiveHint: false } }, async (args: any) => {
      const started = Date.now();
      let ok = false, summary = "";
      try {
        const needsWrite = o.write || (o.writeWhen?.(args) ?? false);
        if (needsWrite && !scopes.has("fortress.write")) throw new Error(`${name} needs the fortress.write scope; reconnect and grant it`);
        if (!scopes.has("fortress.read") && !scopes.has("fortress.write")) throw new Error("token has no fortress scope");
        const result = await run(args);
        ok = true; summary = summarizeResult(result);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 1) }] };
      } catch (e) {
        summary = e instanceof Error ? e.message : String(e);
        return { isError: true, content: [{ type: "text" as const, text: summary }] };
      } finally {
        const { error } = await service.from("mcp_audit_log").insert({
          user_id: user.id, user_email: user.email, client_id: claims.client_id, tool: name,
          args: auditArgs(args), ok, summary: summary.slice(0, 1000), duration_ms: Date.now() - started,
        });
        if (error) console.error("[mcp] audit insert failed", error.message);
      }
    });

  const siteId = z.string().uuid().describe("sites.id of a Fortress_Fund site (see list_fortress_sites)");
  // Read-only tools that work on any client's site (store.readableSite): the caller's own row-level security decides what is visible.
  const anySiteId = z.string().uuid().describe("sites.id of any site you can see: a Fortress_Fund site (list_fortress_sites) or another client's site (list_client_sites)");
  // Connected clients cache a tool list. A parameter added after a client connected reaches this server
  // as a string (the client does not know its type), so the late-added flags accept "true"/"false" too.
  const signOpt = (c: unknown, key: string): boolean => {
    let v: unknown = c;
    if (typeof v === "string") { try { v = JSON.parse(v); } catch { return false; } }
    const x = (v as Record<string, unknown> | null)?.[key];
    return x === true || x === "true";
  };
  const flag = z.preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean()).optional();
  const emailList = (v: string) => v.split(/[,;\s]+/).map((e) => e.trim()).filter(Boolean);
  const verdicts = z.union([z.string(), z.record(z.any())]).describe("verdicts.json content (object or text)");

  // The "client:" forms and get_site on another client's site exist so a connected client holding a cached
  // tool list can reach the cross-client read tools (list_clients, list_client_sites, get_site_meters).
  tool("list_sites", "List Fortress_Fund sites, optionally filtered by name. filter=\"client:\" lists every client you can see instead (same as list_clients); filter=\"client:<name, part of it, or id>\" lists that client's sites (same as list_client_sites). Other clients' sites are read-only.",
    { filter: z.string().optional() },
    async ({ filter }: { filter?: string }) => {
      const f = parseSitesFilter(filter);
      return f.kind === "clients" ? extra.list_clients() : f.kind === "client" ? extra.list_client_sites({ client: f.client }) : base.list_sites({ filter: f.filter });
    });
  tool("get_site", "One Fortress site with its COC row counts and import batches (June 2026 batches marked read-only). Optional portal_emails (comma-separated addresses, e.g. a mail's To and CC) adds portal: which of them can open the site's client-portal page, the portal URL and share links (Admin). For a site of another client it returns the read-only meter view instead (same as get_site_meters): client, shops, meter numbers per shop, per inspection meter row and in the asset register.",
    { site_id: anySiteId, portal_emails: z.string().optional(),
      coc_required: z.string().optional().describe("\"all\" or a comma-separated list of shop names: runs set_coc_required for this site instead (dry run unless coc_required_apply=true with coc_required_confirm_token)"),
      coc_required_apply: flag, coc_required_confirm_token: z.string().optional() },
    async ({ site_id, portal_emails, coc_required, coc_required_apply, coc_required_confirm_token }: { site_id: string; portal_emails?: string; coc_required?: string; coc_required_apply?: boolean; coc_required_confirm_token?: string }) => {
      if (coc_required?.trim()) {
        const shops = coc_required.trim().toLowerCase() === "all" ? undefined : coc_required.split(/\s*,\s*/).filter(Boolean);
        return extra.set_coc_required({ site_id, shops, dry_run: coc_required_apply !== true, confirm_token: coc_required_confirm_token });
      }
      // Another client's site: read-only meter view. COC counts, the portal and every write stay Fortress-only.
      if ((await store.readableSite(site_id)).client_id !== store.client.id) return extra.get_site_meters({ site_id });
      const site = await base.get_site({ site_id });
      if (!portal_emails?.trim()) return site;
      const [access, links] = await Promise.all([extra.check_portal_access({ site_id, emails: emailList(portal_emails) }), extra.get_portal_links({ site_id })]);
      return { ...(site as Record<string, unknown>), portal: { access, links } };
    }, { writeWhen: (a) => !!a?.coc_required && a?.coc_required_apply === true });
  tool("list_cocs", "COC certificate rows for a Fortress site (live rows unless include_superseded).", { site_id: siteId, include_superseded: z.boolean().optional() }, base.list_cocs);
  tool("get_verdicts", "Final and proposed verdicts for a Fortress site's live COC rows, with failed rules.", { site_id: siteId }, base.get_verdicts);
  tool("export_snapshot", "Save a JSON snapshot of the site's COC tables (stored server-side in mcp_fortress_snapshots). Changes no COC data.", { site_id: siteId }, base.export_snapshot);
  tool("dry_run_replace_cocs", "Plan replacing a site's COC rows from a re-verification verdicts.json. Writes nothing. Returns the diff and a confirm token.", { site_id: siteId, json: verdicts }, base.dry_run_replace_cocs);
  tool("replace_cocs", "Apply a dry-run plan: snapshot first, then insert PROPOSED rows (no final verdicts, no deletes) for that site only. Needs the confirm token from dry_run_replace_cocs for the same site and JSON. Requires fortress.write.",
    { site_id: siteId, json: verdicts, confirm_token: z.string() }, base.replace_cocs, { write: true });

  // invite="email|Full Name|agency; email|Full Name|agency" (agency Broll, JHI or all; full name optional).
  const parseInvites = (v: string) => v.split(/\s*;\s*/).map((x) => x.trim()).filter(Boolean).map((row) => {
    const [email = "", full_name = "", agency = ""] = row.split("|").map((x) => x.trim());
    return { email, full_name: full_name || undefined, agency };
  });
  tool("list_fortress_sites", "All Fortress sites: id, name, managing agent, stored contact emails, COC row count, shop count. include=\"portal_users\" adds the Fortress client-portal users (agency scope, sign-in state; Admin). invite=\"email|Full Name|agency; ...\" (agency Broll, JHI or all) runs invite_portal_users instead: invite_dry_run=true (default) lists who would be emailed and returns a confirm token; invite_dry_run=false with invite_confirm_token sends the invite emails (fortress.write + Admin).",
    { include: z.string().optional(), invite: z.string().optional(), invite_dry_run: flag, invite_confirm_token: z.string().optional() },
    async ({ include, invite, invite_dry_run, invite_confirm_token }: { include?: string; invite?: string; invite_dry_run?: boolean; invite_confirm_token?: string }) => {
      if (invite?.trim()) return extra.invite_portal_users({ users: parseInvites(invite), dry_run: invite_dry_run !== false, confirm_token: invite_confirm_token });
      const sites = await extra.list_fortress_sites();
      return include?.includes("portal_users") ? { ...sites, portal_users: await extra.list_portal_users() } : sites;
    }, { writeWhen: (a) => !!a?.invite && a?.invite_dry_run === false });
  tool("get_site_kpis", "Site KPIs: subsections; asset register (total, verified, discrepancies, not found, extra); COC over COC-required shops (pass/fail/review on file, no COC); open snags by severity with shop and text; date of the data.", { site_id: siteId }, extra.get_site_kpis);
  tool("get_site_coc_detail", "Per shop: certificates (cert no, verdict, verdict_alt, review status, failing rules) and the shop's COC status as the Site COC Report shows it. link=true runs link_unlinked_cocs instead (dry run unless link_apply=true with link_confirm_token).",
    { site_id: siteId, link: flag, link_apply: flag, link_confirm_token: z.string().optional(), link_exclude: z.string().optional().describe("comma-separated certificate row ids to leave unlinked") },
    async ({ site_id, link, link_apply, link_confirm_token, link_exclude }: { site_id: string; link?: boolean; link_apply?: boolean; link_confirm_token?: string; link_exclude?: string }) =>
      link ? extra.link_unlinked_cocs({ site_id, dry_run: link_apply !== true, confirm_token: link_confirm_token, exclude: emailList(link_exclude ?? "") }) : extra.get_site_coc_detail({ site_id }),
    { writeWhen: (a) => a?.link === true && a?.link_apply === true });
  const cocUpload = (a: any) => {
    const u = typeof a.coc_upload === "string" ? JSON.parse(a.coc_upload) : a.coc_upload;
    if (u?.step === "url") return extra.coc_upload_url({ site_id: a.site_id, file_name: u.file_name, sha256: u.sha256, bytes: u.bytes });
    if (u?.step === "register") return extra.coc_upload_register({ site_id: a.site_id, file_name: u.file_name, path: u.path, sha256: u.sha256, bytes: u.bytes, upload_token: u.upload_token, dry_run: a.dry_run, confirm_token: a.confirm_token });
    throw new Error("coc_upload: step must be \"url\" or \"register\"");
  };
  // create_subsections is also reachable through set_coc_required, for clients holding a cached tool list.
  tool("set_coc_required", "Flag a Fortress site's shops as COC-required: every shop not yet flagged, or the named shops. dry_run=true (default) lists them (with whether certificates are on file) and returns a confirm token; dry_run=false applies it (fortress.write + Admin). With create_subsections it runs create_subsections instead.",
    { site_id: siteId, shops: z.array(z.string()).optional(), dry_run: z.boolean().optional(), confirm_token: z.string().optional(),
      create_subsections: z.any().optional().describe("runs create_subsections with this list instead: array (or JSON string) of {name, tenant_name?, shop_number?, meter_serial_number?}"),
      delete_subsections: z.any().optional().describe("runs delete_subsections instead: array (or JSON string) of {id: subsection id, note}"),
      reject_cocs: z.any().optional().describe("runs reject_cocs instead: array (or JSON string) of {id: certificate row id, note}"),
      swap_site_names: z.string().optional().describe("runs swap_site_names instead: the other site's id"),
      move_cocs: z.any().optional().describe("runs move_cocs instead: {to_site_id, rows: [{id, subsection_id, note}]} (object or JSON string)"),
      not_required: z.union([z.boolean(), z.enum(["true", "false"])]).optional().describe("true: mark the named `shops` as NOT requiring a COC (e.g. minisubs, generators); shops holding live certificates are refused"),
      add_cocs: z.any().optional().describe("runs add_cocs instead: array (or JSON string) of new re-verification docs {id: \"add-...\", file, cert_no, cls_type I|S|U, verdict PASS|FAIL|REVIEW, verdict_alt?, reason, rules: [{rule, res, note?, val?}], subsection_id, db?, date?, ...}; inserts PROPOSED rows only, touches no existing row (dry_run / confirm_token as usual)"),
      coc_upload: z.any().optional().describe("runs the COC file upload instead: {step: \"url\", file_name, sha256?, bytes?} = coc_upload_url; {step: \"register\", file_name, path, sha256?, bytes?, upload_token} = coc_upload_register (with this call's dry_run / confirm_token). Object or JSON string") },
    (a: any) => (a.coc_upload != null ? cocUpload(a)
      : a.add_cocs != null ? extra.add_cocs({ site_id: a.site_id, docs: a.add_cocs, dry_run: a.dry_run, confirm_token: a.confirm_token })
      : a.create_subsections != null ? extra.create_subsections({ site_id: a.site_id, subsections: a.create_subsections, dry_run: a.dry_run, confirm_token: a.confirm_token })
      : a.delete_subsections != null ? extra.delete_subsections({ site_id: a.site_id, subsections: a.delete_subsections, dry_run: a.dry_run, confirm_token: a.confirm_token })
      : a.reject_cocs != null ? extra.reject_cocs({ site_id: a.site_id, rows: a.reject_cocs, dry_run: a.dry_run, confirm_token: a.confirm_token })
      : a.swap_site_names != null ? extra.swap_site_names({ site_id: a.site_id, other_site_id: a.swap_site_names, dry_run: a.dry_run, confirm_token: a.confirm_token })
      : a.move_cocs != null ? extra.move_cocs({ site_id: a.site_id, to_site_id: (typeof a.move_cocs === "string" ? JSON.parse(a.move_cocs) : a.move_cocs)?.to_site_id, rows: (typeof a.move_cocs === "string" ? JSON.parse(a.move_cocs) : a.move_cocs)?.rows, dry_run: a.dry_run, confirm_token: a.confirm_token })
      : extra.set_coc_required({ ...a, not_required: a.not_required === true || a.not_required === "true" })),
    { writeWhen: (a) => a?.dry_run === false || (a?.coc_upload != null && /"?step"?\s*:\s*"url"/.test(typeof a.coc_upload === "string" ? a.coc_upload : JSON.stringify(a.coc_upload))) });
  tool("coc_upload_url", "Step 1 of uploading a COC file into a Fortress site's COC pool (the app's Site COC upload place): returns a short-lived signed URL to PUT the file to, and an upload_token. Name files with the certificate number first (e.g. NM-1751468_SHOP-12-TRADING_I.pdf) so the pool can match them. PDF/DOC/DOCX/JPG/PNG/HTML, max 50 MB (fortress.write + Admin).",
    { site_id: siteId, file_name: z.string(), sha256: z.string().optional(), bytes: z.number().optional() }, extra.coc_upload_url, { write: true });
  tool("coc_upload_register", "Step 2: confirm the uploaded file and add it to the site's COC pool; it is matched to its shop by the certificate number in the file name exactly as the app does, otherwise it goes to the pool's Exceptions queue. Only this file is processed; matches to June 2026 rows are held. dry_run=true (default) shows where it will land and returns a confirm token (fortress.write + Admin).",
    { site_id: siteId, file_name: z.string(), path: z.string(), sha256: z.string().optional(), bytes: z.number().optional(), upload_token: z.string(), dry_run: z.boolean().optional(), confirm_token: z.string().optional() },
    extra.coc_upload_register, { writeWhen: (a) => a?.dry_run === false });
  tool("link_unlinked_cocs", "Link a site's live certificate rows that have no shop to a shop: by the DB/COC schedule, by shop number, or by a clear name match (folder name, DB name, location). Weak or ambiguous matches are listed for review, not written; June 2026 rows are held. dry_run=true (default) returns the plan with before/after shop counts and a confirm token; dry_run=false applies it, snapshot first (fortress.write + Admin).",
    { site_id: siteId, dry_run: z.boolean().optional(), confirm_token: z.string().optional(), exclude: z.array(z.string()).optional().describe("certificate row ids to leave unlinked"),
      assign: z.any().optional().describe("manual links a reviewer has matched (e.g. from the tenant schedule): array (or JSON string) of {id: certificate row id, subsection_id, note}. They replace the automatic decision for those rows; only live unlinked rows of this site and shops of this site") },
    extra.link_unlinked_cocs, { writeWhen: (a) => a?.dry_run === false });
  tool("swap_site_names", "Swap the name and address of two Fortress sites whose records are the wrong way round (each holds the other's shops and inspections). dry_run=true (default) shows before/after and returns a confirm token (fortress.write + Admin).",
    { site_id: siteId, other_site_id: z.string().uuid(), dry_run: z.boolean().optional(), confirm_token: z.string().optional() },
    extra.swap_site_names, { writeWhen: (a) => a?.dry_run === false });
  tool("move_cocs", "Move live certificate rows filed under the wrong site to another Fortress site (or, with to_site_id omitted or equal to site_id, relink them to another shop on the same site); a linked COC document follows. rows: [{id, subsection_id (target shop), note}]. dry_run=true (default) returns the plan and a confirm token; snapshot of both sites before writing (fortress.write + Admin).",
    { site_id: siteId, to_site_id: z.string().uuid(), rows: z.any(), dry_run: z.boolean().optional(), confirm_token: z.string().optional() },
    extra.move_cocs, { writeWhen: (a) => a?.dry_run === false });
  tool("add_cocs", "Add newly received COCs to a site as PROPOSED re-verification rows linked to the given shops, without changing any existing row (unlike replace_cocs, which needs the site's full verdicts.json). Older live rows of the same certificate on the same shop (not June 2026) are linked for supersede at sign-off. dry_run=true (default) lists the rows and returns a confirm token; dry_run=false writes them, snapshot first (fortress.write + Admin). Then sign off with sign_off_verdicts.",
    { site_id: siteId, docs: z.any().describe("array (or JSON string) of {id: \"add-...\", file, cert_no, cls_type, verdict, verdict_alt?, reason, rules, subsection_id, db?, date?, address?, reg_person?, reg_no?, form?, confidence?, flags?}"), dry_run: z.boolean().optional(), confirm_token: z.string().optional() },
    extra.add_cocs, { writeWhen: (a) => a?.dry_run === false });
  tool("reject_cocs", "Park certificate rows that must not count as 'rejected' (kept for audit, out of every live count): duplicates or blank shells of a certificate already on file, certificates filed under the wrong site, tenancies that no longer exist. rows: array (or JSON string) of {id, note}. Signed-off rows go through withdraw_coc_certificate. dry_run=true (default) lists them and returns a confirm token; dry_run=false applies it, snapshot first (fortress.write + Admin).",
    { site_id: siteId, rows: z.any().describe("array (or JSON string) of {id: certificate row id, note}"), dry_run: z.boolean().optional(), confirm_token: z.string().optional() },
    extra.reject_cocs, { writeWhen: (a) => a?.dry_run === false });
  tool("delete_subsections", "Soft-delete shops that do not belong to a site (deleted_at set, reversible). Refuses a shop that still has live certificates. subsections: array (or JSON string) of {id, note}. dry_run=true (default) lists them and returns a confirm token; dry_run=false applies it, snapshot first (fortress.write + Admin).",
    { site_id: siteId, subsections: z.any().describe("array (or JSON string) of {id: subsection id, note}"), dry_run: z.boolean().optional(), confirm_token: z.string().optional() },
    extra.delete_subsections, { writeWhen: (a) => a?.dry_run === false });
  tool("create_subsections", "Add shops (subsections) to a Fortress site, flagged COC-required, e.g. from the client's tenant schedule: array (or JSON string) of {name, tenant_name, shop_number, meter_serial_number}. Names the site already has (case-insensitive) are skipped; no deletes or renames. dry_run=true (default) lists what would be created and returns a confirm token; dry_run=false applies it, snapshot first (fortress.write + Admin).",
    { site_id: siteId, subsections: z.any().describe("array (or JSON string) of {name, tenant_name?, shop_number?, meter_serial_number?}"), dry_run: z.boolean().optional(), confirm_token: z.string().optional() },
    extra.create_subsections, { writeWhen: (a) => a?.dry_run === false });
  tool("list_site_reports", "Saved reports for a site (site reports and inspection reports): kind, date, file_id. Any site you can see, Fortress or another client's.", { site_id: anySiteId }, extra.list_site_reports);
  tool("get_report", "A saved report: 15-minute signed download URL plus the PDF's extracted text. Any site you can see, Fortress or another client's.", { file_id: z.string().describe("file_id from list_site_reports") }, extra.get_report);
  tool("list_clients", "Every client you can see, with its number of sites. Only Fortress_Fund sites take the COC, verdict, portal and write tools; sites of other clients are read-only.", {}, extra.list_clients);
  tool("list_client_sites", "Sites of one client, any client you can see: id, name, address, site type, supply authority, shops, shops with a meter number, inspections. Read-only.",
    { client: z.string().describe("client name, part of it, or clients.id (see list_clients); case, spaces, _ and - do not matter"), filter: z.string().optional().describe("part of a site name") }, extra.list_client_sites);
  tool("get_site_meters", "Meter numbers recorded for a site, any site you can see: per shop or board (subsection), per meter row of each inspection (board, shop, serial, CT ratio, breaker size) and in the imported asset register, plus the distinct meter numbers and where each was recorded. Read-only.",
    { site_id: anySiteId }, extra.get_site_meters);
  tool("sign_off_verdicts", "Sign off a site's proposed COC verdicts with the judgement policy (final verdict = verdict_alt), same rules as the 27 Oct 2026 run: differing older final verdicts, June 2026 rows and rows linked to another shop are held. dry_run=true (default) returns counts and a confirm token; dry_run=false applies it (fortress.write + Admin).",
    { site_id: siteId, policy: z.literal("judgement").optional(), dry_run: z.boolean().optional(), confirm_token: z.string().optional(),
      override_older_finals: flag.describe("true = the October judgement verdict wins over a differing older final verdict (ruling 27 Oct 2026); June 2026 and other-shop holds stay"),
      mode: z.enum(["sign", "resign", "correct"]).optional().describe("sign (default): sign proposed rows. resign: same as resign_signed_verdicts (re-sign signed-off rows to their judgement verdict). correct: same as correct_signed_verdicts (needs corrections)"),
      corrections: z.any().optional().describe("mode=correct only: array (or JSON string) of {id, rules:{code:res}, verdict?, reasons?, note}") },
    // mode=sign with corrections {supersede_june: true}: the site-scoped opt-in that lets October rows
    // supersede linked June 2026 rows (reached through corrections because clients cache the schema).
    (a: any) => (a.mode === "resign" ? extra.resign_signed_verdicts(a) : a.mode === "correct" ? extra.correct_signed_verdicts(a)
      : extra.sign_off_verdicts({ ...a, supersede_june: signOpt(a.corrections, "supersede_june"), own_shop_only: signOpt(a.corrections, "own_shop_only") })), { writeWhen: (a) => a?.dry_run === false });
  tool("correct_signed_verdicts", "A reviewer's corrections to a site's SIGNED-OFF (or legacy final) COC rows after re-reading the scans: per row the rules the scan contradicts ({code: PASS|FAIL|CV|N/A|ASSERTED|FLAG}), optionally the resulting verdict (derived from the rules when omitted; a remaining FAIL rule forces FAIL), new reasons text and a note saying what the scan shows. Changes only verdict, rules, reasons and the sign-off note; the batch's proposed verdict and rule_results stay as the audit trail. June 2026 rows are held. dry_run=true (default) returns the changes with before/after shop counts and a confirm token; dry_run=false applies it, snapshot first (fortress.write + Admin).",
    { site_id: siteId, corrections: z.any().describe("array (or JSON string) of {id, rules:{code:res}, verdict?, reasons?, note}"), dry_run: z.boolean().optional(), confirm_token: z.string().optional() },
    extra.correct_signed_verdicts, { writeWhen: (a) => a?.dry_run === false });
  tool("resign_signed_verdicts", "Re-sign a site's SIGNED-OFF COC rows whose final verdict or rules differ from their judgement verdict (e.g. strict FAIL on C5 only): verdict := verdict_alt, rules := judgement rules. June 2026 rows are held. dry_run=true (default) lists the changes with before/after shop counts and returns a confirm token; dry_run=false applies it, snapshot first (fortress.write + Admin).",
    { site_id: siteId, dry_run: z.boolean().optional(), confirm_token: z.string().optional() },
    extra.resign_signed_verdicts, { writeWhen: (a) => a?.dry_run === false });
  tool("list_portal_users", "Fortress client-portal users: email, name, role, agency scope (Broll / JHI / all), status (active = has signed in; invited_never_signed_in), last sign-in, number of visible sites; plus pending invites not yet linked.", {}, extra.list_portal_users);
  tool("check_portal_access", "For a site and a list of email addresses (e.g. a mail's To/CC): which of them can open the site's client-portal page today. Verdicts: ok, needs_resend, user_but_site_outside_scope, account_not_on_fortress_client, pending_invite_only, not_a_user, invalid_email. Returns the portal_url.",
    { site_id: siteId, emails: z.array(z.string()).min(1).max(100) }, extra.check_portal_access);
  tool("get_portal_links", "A site's client-portal URL (login required) and any active no-login share links that cover it (site, agency or whole-portfolio scope).", { site_id: siteId }, extra.get_portal_links);
  tool("invite_portal_users", "Invite (or re-send to never-signed-in) Fortress portal users through the app's invite-user function: role Client on Fortress_Fund, agency 'Broll', 'JHI' or 'all'. Skips active users, staff and accounts on other clients, and never changes an existing user's agency. dry_run=true (default) lists who would be emailed and returns a confirm token; dry_run=false sends the invite emails (fortress.write + Admin).",
    { users: z.array(z.object({ email: z.string(), full_name: z.string().optional(), agency: z.string().describe("Broll, JHI or all (fund level). Required: a fund-level user sees every Fortress site") })).min(1).max(50), dry_run: z.boolean().optional(), confirm_token: z.string().optional() },
    extra.invite_portal_users, { writeWhen: (a) => a?.dry_run === false });
  tool("regenerate_site_reports", "Regenerate and save a site's reports with the same generator as the site's 'All reports' panel (run in a headless browser as you). kinds: site-coc, fortress-checklist, site-summary, asset-verification, inspection. Site-level kinds run in full; inspection reports run in batches of max_inspection_reports (default 5) per call: pass the returned resume.pending_before on the next call and repeat until resume.inspection_remaining is 0. Returns the saved file_ids. Requires fortress.write.",
    {
      site_id: siteId, kinds: z.array(z.enum(Object.keys(REPORT_KINDS) as [ReportKind, ...ReportKind[]])).min(1),
      max_inspection_reports: z.number().int().min(1).max(10).optional().describe("inspection reports per call (default 5)"),
      pending_before: z.string().datetime({ offset: true }).optional().describe("resume marker from the previous call: inspection reports generated at or after this time are skipped"),
    },
    async ({ site_id, kinds, max_inspection_reports, pending_before }: { site_id: string; kinds: ReportKind[]; max_inspection_reports?: number; pending_before?: string }) => {
      const site = await store.fortressSite(site_id);
      const since = new Date().toISOString();
      const pendingBefore = pending_before ?? since;
      const ttl = 15 * 60;
      const run = await regenerateInBrowser({
        origin, siteId: site.id, kinds, supabaseUrl: supabaseUrl(), accessToken: mintUserJwt(user.id, user.email, ttl),
        expiresAt: Math.floor(Date.now() / 1000) + ttl, user: u.user as unknown as Record<string, unknown>, deadlineMs: t0 + 280_000,
        inspection: kinds.includes("inspection") ? { max: max_inspection_reports ?? 5, pendingBefore } : undefined,
      });
      const insp = run.inspection;
      const resume = kinds.includes("inspection") && insp
        ? { pending_before: pendingBefore, inspection_remaining: Math.max(0, insp.pending - insp.selected), note: insp.pending - insp.selected > 0 ? "call again with kinds [\"inspection\"] and this pending_before" : "all inspection reports done for this pass" }
        : null;
      return { site: { id: site.id, name: site.name.trim() }, kinds, run, resume, saved: await savedSince(sb, site.id, since) };
    }, { write: true });

  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(req);
}
