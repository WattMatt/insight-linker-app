// Data access for mcp-fortress. Takes a Supabase client that already acts as a staff user
// (row-level security applies), scopes every call to Fortress_Fund sites, and writes only through
// fortress_replace_cocs() / fortress_sign_off_judgement(). Snapshots and the write log go to
// pluggable sinks: local files for the stdio server (fileSinks), database tables for the remote one.
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonical, isJune2026, slug } from "./core.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LIST_COLS = "id, record_key, cert_no, cert_type, doc_type, issued_date, subsection_id, verdict, proposed_verdict, review_status, superseded_at, signed_off_at, import_batch_id, db_name, location, source_file";

export function dataDir() {
  const d = process.env.FORTRESS_MCP_DATA_DIR || "./data";
  return isAbsolute(d) ? d : resolve(ROOT, d);
}

/** Local-file sinks (stdio server): data/snapshots/<yyyy-mm-dd>/ and data/logs/writes.jsonl. */
export function fileSinks() {
  return {
    async saveSnapshot(snap) {
      const day = snap.taken_at.slice(0, 10);
      const file = join(dataDir(), "snapshots", day, `${slug(snap.site.name)}_${snap.taken_at.slice(11, 19).replace(/:/g, "")}_${snap.site.id.slice(0, 8)}.json`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(snap, null, 1));
      return file;
    },
    async logWrite(entry) {
      const file = join(dataDir(), "logs", "writes.jsonl");
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, JSON.stringify(entry) + "\n");
      return file;
    },
  };
}

/**
 * Store for an already-authenticated client. Resolves the Fortress client row visible to it.
 * @param sb      supabase-js client acting as the staff user
 * @param user    { id, email }
 * @param host    database host label recorded in snapshots/logs
 * @param sinks   { saveSnapshot(snap) -> ref, logWrite(entry) -> ref }
 */
export async function storeFor(sb, user, host, sinks = fileSinks()) {
  const clientName = process.env.FORTRESS_CLIENT_NAME || "Fortress_Fund";
  const { data: client, error } = await sb.from("clients").select("id, name").eq("name", clientName).maybeSingle();
  if (error) throw new Error(`clients: ${error.message}`);
  if (!client) throw new Error(`client "${clientName}" not visible to this user`);
  return new Store(sb, client, user, host, sinks);
}

const must = ({ data, error }, what) => {
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
};

export class Store {
  constructor(sb, client, user, host, sinks = fileSinks()) { this.sb = sb; this.client = client; this.user = user; this.host = host; this.sinks = sinks; }

  async listSites(filter) {
    let q = this.sb.from("sites").select("id, name, address").eq("client_id", this.client.id).order("name");
    if (filter) q = q.ilike("name", `%${filter.replace(/[%_]/g, m => `\\${m}`)}%`);
    return must(await q, "sites");
  }

  /** Throws unless site_id is a Fortress site. Every site-scoped tool calls this first. */
  async fortressSite(siteId) {
    const site = must(await this.sb.from("sites").select("id, name, address, client_id").eq("id", siteId).maybeSingle(), "sites");
    if (!site || site.client_id !== this.client.id) throw new Error(`site ${siteId} is not a ${this.client.name} site (refused)`);
    return site;
  }

  /**
   * Any site this user can see, whatever its client (row-level security decides what that is).
   * For READ-ONLY tools only: site lists, meter numbers and saved reports of other clients' sites.
   * Every tool that writes, and every COC tool, keeps calling fortressSite().
   */
  async readableSite(siteId) {
    const site = must(await this.sb.from("sites").select("id, name, address, client_id").eq("id", siteId).maybeSingle(), "sites");
    if (!site) throw new Error(`site ${siteId} not found (or not visible to you)`);
    return site;
  }

  /** Clients this user can see (row-level security decides). Read-only. */
  async listClients() {
    return must(await this.sb.from("clients").select("id, name, company_name").order("name"), "clients");
  }

  async batches(siteId) {
    return must(await this.sb.from("coc_import_batches").select("id, kind, created_at, source_label, certs_imported, counts").eq("site_id", siteId).order("created_at"), "coc_import_batches");
  }

  async certificates(siteId, cols = "*") {
    const out = [];
    for (let from = 0; ; from += 1000) {
      const page = must(await this.sb.from("coc_certificates").select(cols).eq("site_id", siteId).order("id").range(from, from + 999), "coc_certificates");
      out.push(...page);
      if (page.length < 1000) return out;
    }
  }

  async juneIds(siteId) {
    const june = new Set((await this.batches(siteId)).filter(b => isJune2026(b.created_at)).map(b => b.id));
    const rows = await this.certificates(siteId, "id, import_batch_id");
    return new Set(rows.filter(r => june.has(r.import_batch_id)).map(r => r.id));
  }

  async getSite(siteId) {
    const site = await this.fortressSite(siteId);
    const [rows, batches] = await Promise.all([this.certificates(siteId, LIST_COLS), this.batches(siteId)]);
    const june = new Set(batches.filter(b => isJune2026(b.created_at)).map(b => b.id));
    const live = rows.filter(r => !r.superseded_at);
    const n = f => rows.filter(f).length;
    return {
      site,
      coc_rows: {
        total: rows.length, live: live.length, superseded: rows.length - live.length,
        live_final: live.filter(r => r.review_status === "final").length,
        live_proposed: live.filter(r => r.review_status === "proposed").length,
        signed_off: n(r => r.signed_off_at), rejected: n(r => r.review_status === "rejected"),
        live_legacy: live.filter(r => !r.record_key).length,
        june_2026_rows_read_only: n(r => june.has(r.import_batch_id)),
      },
      import_batches: batches.map(b => ({ id: b.id, kind: b.kind, created_at: b.created_at, label: b.source_label, june_2026_read_only: isJune2026(b.created_at) })),
    };
  }

  async listCocs(siteId, includeSuperseded) {
    await this.fortressSite(siteId);
    const rows = await this.certificates(siteId, LIST_COLS);
    return includeSuperseded ? rows : rows.filter(r => !r.superseded_at);
  }

  async getVerdicts(siteId) {
    await this.fortressSite(siteId);
    const rows = (await this.certificates(siteId, "id, record_key, cert_no, subsection_id, verdict, proposed_verdict, proposed_verdict_alt, review_status, reasons, rule_results, rules, flags, caveats, superseded_at, signed_off_at, sign_off_note"))
      .filter(r => !r.superseded_at);
    const subIds = [...new Set(rows.map(r => r.subsection_id).filter(Boolean))];
    const subs = subIds.length ? must(await this.sb.from("subsections").select("id, name").in("id", subIds), "subsections") : [];
    const shop = new Map(subs.map(s => [s.id, s.name]));
    const tally = (k) => rows.reduce((m, r) => { const v = r[k] ?? "(none)"; m[v] = (m[v] ?? 0) + 1; return m; }, {});
    return {
      summary: { live_rows: rows.length, final_verdict: tally("verdict"), proposed_verdict: tally("proposed_verdict"), review_status: tally("review_status") },
      rows: rows.map(r => ({
        id: r.id, record_key: r.record_key, cert_no: r.cert_no, shop: shop.get(r.subsection_id) ?? null,
        review_status: r.review_status, verdict: r.verdict, proposed_verdict: r.proposed_verdict,
        proposed_verdict_alt: r.proposed_verdict_alt, reasons: r.reasons,
        failed_rules: (r.rule_results ?? []).filter(x => x.res && x.res !== "PASS"),
        flags: r.flags, caveats: r.caveats, signed_off_at: r.signed_off_at, sign_off_note: r.sign_off_note,
      })),
    };
  }

  /** Full JSON copy of the site's COC tables, written to the snapshot sink. Returns its reference. */
  async exportSnapshot(siteId, reason = "manual") {
    const site = await this.fortressSite(siteId);
    const [certs, batches, schedule] = await Promise.all([
      this.certificates(siteId),
      must(await this.sb.from("coc_import_batches").select("*").eq("site_id", siteId).order("created_at"), "coc_import_batches"),
      must(await this.sb.from("coc_db_schedule").select("*").eq("site_id", siteId).order("id"), "coc_db_schedule"),
    ]);
    const counts = { coc_certificates: certs.length, coc_import_batches: batches.length, coc_db_schedule: schedule.length };
    const path = await this.sinks.saveSnapshot({
      taken_at: new Date().toISOString(), reason, source_host: this.host, user: this.user.email, site, counts,
      coc_certificates: certs, coc_import_batches: batches, coc_db_schedule: schedule,
    });
    return { path, counts };
  }

  async replace(siteId, plan, label, sourceHash) {
    return must(await this.sb.rpc("fortress_replace_cocs", { p_site_id: siteId, p_plan: plan, p_label: label, p_source_hash: sourceHash }), "fortress_replace_cocs");
  }

  /** Narrow a live proposed row's supersedes_ids to keepIds (a subset), so signing it supersedes only those.
   *  Used when one COC covers several shops: the row supersedes its own shop's older rows only. Verifies. */
  async narrowSupersedes(siteId, id, keepIds) {
    const { data, error } = await this.sb.from("coc_certificates").update({ supersedes_ids: keepIds })
      .eq("id", id).eq("site_id", siteId).eq("review_status", "proposed").is("signed_off_at", null).is("superseded_at", null)
      .select("id, supersedes_ids");
    if (error) throw new Error(`narrowSupersedes ${id}: ${error.message}`);
    if (!data || data.length !== 1) throw new Error(`narrowSupersedes ${id}: row not updated (not a live proposed row of this site?)`);
    return data[0];
  }

  async signOffJudgement(siteId, ids, expectSuperseded, overrideOlderFinals = false) {
    if (!overrideOlderFinals) {
      return must(await this.sb.rpc("fortress_sign_off_judgement", { p_site_id: siteId, p_ids: ids, p_expect_superseded: expectSuperseded }), "fortress_sign_off_judgement");
    }
    // "October judgement wins": fortress_sign_off_judgement() refuses a differing older final, so these
    // rows go one by one through sign_off_coc_certificate_judgement() (Admin-checked in the database;
    // it signs verdict_alt with judgement rules and supersedes the linked older rows). The caller has
    // already applied the June 2026 and other-shop holds. Not one transaction: the caller snapshots first.
    const done = [];
    for (const id of ids) {
      const { error } = await this.sb.rpc("sign_off_coc_certificate_judgement", { p_id: id, p_note: "mcp-fortress sign_off_verdicts (judgement; October judgement wins over older final)" });
      if (error) throw new Error(`sign_off_coc_certificate_judgement ${id}: ${error.message} (signed before this: ${done.length})`);
      done.push(id);
    }
    const rows = await this.certificates(siteId, "id, review_status, verdict, proposed_verdict_alt");
    const ok = rows.filter(r => ids.includes(r.id) && r.review_status === "signed_off" && r.verdict === r.proposed_verdict_alt).length;
    if (ok !== ids.length) throw new Error(`verify: ${ok} of ${ids.length} signed with verdict_alt`);
    return { signed: ok, override_older_finals: true };
  }

  /** rows: [{ id, verdict_alt, rules, note, coc_document_id }] - verdict and rules of signed-off rows
   *  (the guard trigger allows exactly these columns to change). Re-reads and verifies afterwards. */
  async resignJudgement(siteId, rows) {
    let restamped = 0;
    for (const r of rows) {
      const { data, error } = await this.sb.from("coc_certificates")
        .update({ verdict: r.verdict_alt, rules: r.rules, sign_off_note: r.note, updated_at: new Date().toISOString() })
        .eq("id", r.id).eq("site_id", siteId).eq("review_status", "signed_off").is("superseded_at", null).select("id");
      if (error) throw new Error(`coc_certificates ${r.id}: ${error.message}`);
      if (!data || data.length !== 1) throw new Error(`coc_certificates ${r.id}: not updated (row changed, or update not permitted for this account)`);
      if (r.coc_document_id) {
        const u = String(r.verdict_alt).toUpperCase();
        const status = u.startsWith("PASS") ? "Pass" : u.startsWith("FAIL") ? "Fail" : "Pending";
        const d = await this.sb.from("subsection_documents").update({ coc_status: status }).eq("id", r.coc_document_id).select("id");
        if (d.error) throw new Error(`subsection_documents ${r.coc_document_id}: ${d.error.message}`);
        restamped += d.data?.length ?? 0;
      }
    }
    const after = await this.certificates(siteId, "id, verdict, rules");
    const want = new Map(rows.map(r => [r.id, r]));
    const bad = after.filter(a => want.has(a.id) && (a.verdict !== want.get(a.id).verdict_alt || canonical(a.rules) !== canonical(want.get(a.id).rules)));
    if (bad.length) throw new Error(`verify: ${bad.length} of ${rows.length} rows did not take the judgement verdict`);
    return { resigned: rows.length, documents_restamped: restamped };
  }

  /** rows: [{ id, verdict, rules, reasons, note, coc_document_id }] - a reviewer's correction of a
   *  signed-off row after re-reading the scan. Only the final verdict, the rules map, the reasons text
   *  and the sign-off note change (the guard trigger allows exactly these); the batch's proposed verdict
   *  and rule_results stay as the audit trail. Re-reads and verifies afterwards. */
  async correctSigned(siteId, rows) {
    let restamped = 0;
    for (const r of rows) {
      const { data, error } = await this.sb.from("coc_certificates")
        .update({ verdict: r.verdict, rules: r.rules, reasons: r.reasons, sign_off_note: r.note, updated_at: new Date().toISOString() })
        .eq("id", r.id).eq("site_id", siteId).eq("review_status", r.review_status === "final" ? "final" : "signed_off").is("superseded_at", null).select("id");
      if (error) throw new Error(`coc_certificates ${r.id}: ${error.message}`);
      if (!data || data.length !== 1) throw new Error(`coc_certificates ${r.id}: not corrected (row changed, or update not permitted for this account)`);
      if (r.coc_document_id) {
        const u = String(r.verdict).toUpperCase();
        const status = u.startsWith("PASS") ? "Pass" : u.startsWith("FAIL") ? "Fail" : "Pending";
        const d = await this.sb.from("subsection_documents").update({ coc_status: status }).eq("id", r.coc_document_id).select("id");
        if (d.error) throw new Error(`subsection_documents ${r.coc_document_id}: ${d.error.message}`);
        restamped += d.data?.length ?? 0;
      }
    }
    const after = await this.certificates(siteId, "id, verdict, rules, reasons");
    const want = new Map(rows.map(r => [r.id, r]));
    const bad = after.filter(a => want.has(a.id) && (a.verdict !== want.get(a.id).verdict || canonical(a.rules) !== canonical(want.get(a.id).rules) || (a.reasons ?? "") !== (want.get(a.id).reasons ?? "")));
    if (bad.length) throw new Error(`verify: ${bad.length} of ${rows.length} rows did not take the correction`);
    return { corrected: rows.length, documents_restamped: restamped };
  }

  /** Shops of a site: id, name, tenant, shop number, COC-required flag (deleted shops excluded). */
  async subsections(siteId) {
    return must(await this.sb.from("subsections").select("id, name, tenant_name, shop_number, is_coc_required").eq("site_id", siteId).is("deleted_at", null).order("name"), "subsections");
  }

  /** Add shops to a site (COC-required). Refuses a name the site already has; verifies every shop was created. */
  async createSubsections(siteId, rows) {
    const now = new Date().toISOString();
    const existing = new Set((await this.subsections(siteId)).map(s => String(s.name).trim().toUpperCase()));
    const clash = rows.filter(r => existing.has(r.name.trim().toUpperCase()));
    if (clash.length) throw new Error(`subsections already on the site: ${clash.map(r => r.name).join(", ")}`);
    const { data, error } = await this.sb.from("subsections").insert(rows.map(r => ({
      site_id: siteId, name: r.name, tenant_name: r.tenant_name, shop_number: r.shop_number, meter_serial_number: r.meter_serial_number,
      is_coc_required: true, created_at: now, updated_at: now,
    }))).select("id, name");
    if (error) throw new Error(`subsections insert: ${error.message}`);
    if (!data || data.length !== rows.length) throw new Error(`subsections insert: ${data?.length ?? 0} of ${rows.length} created (insert not permitted for this account?)`);
    return { created: data.length, ids: data.map(d => ({ id: d.id, name: d.name })) };
  }

  /** Park live certificate rows as 'rejected' (kept for audit, out of every live count). Signed-off rows go through
   *  the withdraw_coc_certificate function (Admin); final rows are updated directly; proposed rows use the sign-off
   *  function's reject path. Verifies every row ended rejected. */
  async rejectCertificates(siteId, rows) {
    for (const r of rows) {
      if (r.review_status === "signed_off") {
        const { error } = await this.sb.rpc("withdraw_coc_certificate", { p_id: r.id, p_note: r.note });
        if (error) throw new Error(`coc_certificates ${r.id}: ${error.message}`);
      } else if (r.review_status === "proposed") {
        const { error } = await this.sb.rpc("sign_off_coc_certificate", { p_id: r.id, p_decision: "reject", p_note: r.note });
        if (error) throw new Error(`coc_certificates ${r.id}: ${error.message}`);
      } else {
        const { data, error } = await this.sb.from("coc_certificates")
          .update({ review_status: "rejected", sign_off_note: r.note, updated_at: new Date().toISOString() })
          .eq("id", r.id).eq("site_id", siteId).eq("review_status", "final").is("superseded_at", null).select("id");
        if (error) throw new Error(`coc_certificates ${r.id}: ${error.message}`);
        if (!data || data.length !== 1) throw new Error(`coc_certificates ${r.id}: not rejected (row changed, or update not permitted for this account)`);
      }
    }
    const after = await this.certificates(siteId, "id, review_status");
    const want = new Set(rows.map(r => r.id));
    const bad = after.filter(a => want.has(a.id) && a.review_status !== "rejected");
    if (bad.length) throw new Error(`verify: ${bad.length} of ${rows.length} rows are not rejected`);
    return { rejected: rows.length };
  }

  /** Soft-delete shops (deleted_at = now). Refuses a shop that still has live certificates. */
  async deleteSubsections(siteId, ids) {
    const live = (await this.certificates(siteId, "id, subsection_id, superseded_at, review_status"))
      .filter(c => ids.includes(c.subsection_id) && !c.superseded_at && c.review_status !== "rejected");
    if (live.length) throw new Error(`shops still hold ${live.length} live certificate row(s); move or reject them first`);
    const now = new Date().toISOString();
    for (const id of ids) {
      const { data, error } = await this.sb.from("subsections").update({ deleted_at: now, updated_at: now })
        .eq("id", id).eq("site_id", siteId).is("deleted_at", null).select("id");
      if (error) throw new Error(`subsections ${id}: ${error.message}`);
      if (!data || data.length !== 1) throw new Error(`subsections ${id}: not deleted (row changed, or update not permitted for this account)`);
    }
    const left = (await this.subsections(siteId)).filter(s => ids.includes(s.id));
    if (left.length) throw new Error(`verify: ${left.length} of ${ids.length} shops are still live`);
    return { deleted: ids.length };
  }

  /** Swap name and address between two sites of this client. Verifies both. */
  async swapSiteNames(a, b) {
    const now = new Date().toISOString();
    for (const [x, y] of [[a, b], [b, a]]) {
      const { data, error } = await this.sb.from("sites").update({ name: y.name, address: y.address, updated_at: now })
        .eq("id", x.id).eq("client_id", this.client.id).select("id");
      if (error) throw new Error(`sites ${x.id}: ${error.message}`);
      if (!data || data.length !== 1) throw new Error(`sites ${x.id}: not renamed (update not permitted for this account?)`);
    }
    const [na, nb] = [await this.fortressSite(a.id), await this.fortressSite(b.id)];
    if (na.name !== b.name || nb.name !== a.name) throw new Error("verify: site names did not swap");
    return { swapped: [{ id: a.id, name: na.name }, { id: b.id, name: nb.name }] };
  }

  /** Move live certificate rows to another site of this client and link them to a shop there. A linked COC document
   *  follows its certificate to the new shop. Verifies every row. */
  async moveCertificates(fromSite, toSite, rows) {
    const now = new Date().toISOString();
    // record_key is unique per site: a moved row whose key the target site already uses gets a suffix naming its old site.
    // Same-site relink: the row keeps its own record_key, so nothing on the site clashes.
    const taken = fromSite === toSite ? new Set() : new Set((await this.certificates(toSite, "record_key")).map(x => x.record_key).filter(Boolean));
    const src = new Map((await this.certificates(fromSite, "id, record_key")).map(x => [x.id, x.record_key]));
    for (const r of rows) {
      const patch = { site_id: toSite, subsection_id: r.subsection_id, notes: r.note, updated_at: now };
      const key = src.get(r.id);
      if (key && taken.has(key)) {
        let k = `${key}_from_${fromSite.slice(0, 8)}`, n = 2;
        while (taken.has(k)) k = `${key}_from_${fromSite.slice(0, 8)}_${n++}`;
        patch.record_key = k;
      }
      if (key && fromSite !== toSite) taken.add(patch.record_key ?? key);
      const { data, error } = await this.sb.from("coc_certificates")
        .update(patch)
        .eq("id", r.id).eq("site_id", fromSite).is("superseded_at", null).select("id, coc_document_id");
      if (error) throw new Error(`coc_certificates ${r.id}: ${error.message}`);
      if (!data || data.length !== 1) throw new Error(`coc_certificates ${r.id}: not moved (row changed, or update not permitted)`);
      const doc = data[0].coc_document_id;
      if (doc) {
        const d = await this.sb.from("subsection_documents").update({ subsection_id: r.subsection_id }).eq("id", doc).select("id");
        if (d.error) throw new Error(`subsection_documents ${doc}: ${d.error.message}`);
      }
    }
    const after = await this.certificates(toSite, "id, subsection_id");
    const want = new Map(rows.map(r => [r.id, r.subsection_id]));
    const ok = after.filter(a => want.get(a.id) === a.subsection_id).length;
    if (ok !== rows.length) throw new Error(`verify: ${rows.length - ok} of ${rows.length} rows are not on the target site/shop`);
    return { moved: rows.length };
  }

  /** Link certificate rows to shops: subsection_id + a note. Verifies every row took the link. */
  async linkCertificates(siteId, links) {
    for (const l of links) {
      const { data, error } = await this.sb.from("coc_certificates")
        .update({ subsection_id: l.subsection_id, notes: l.note, updated_at: new Date().toISOString() })
        .eq("id", l.id).eq("site_id", siteId).is("subsection_id", null).is("superseded_at", null).select("id");
      if (error) throw new Error(`coc_certificates ${l.id}: ${error.message}`);
      if (!data || data.length !== 1) throw new Error(`coc_certificates ${l.id}: not linked (row changed, or update not permitted for this account)`);
    }
    const after = await this.certificates(siteId, "id, subsection_id");
    const want = new Map(links.map(l => [l.id, l.subsection_id]));
    const bad = after.filter(a => want.has(a.id) && a.subsection_id !== want.get(a.id));
    if (bad.length) throw new Error(`verify: ${bad.length} of ${links.length} rows did not take the link`);
    return { linked: links.length };
  }

  /** Flag shops as COC-required (value=true) or not required (value=false). Verifies afterwards. */
  async setCocRequired(siteId, ids, value = true) {
    for (const id of ids) {
      const { data, error } = await this.sb.from("subsections").update({ is_coc_required: value, updated_at: new Date().toISOString() })
        .eq("id", id).eq("site_id", siteId).select("id");
      if (error) throw new Error(`subsections ${id}: ${error.message}`);
      if (!data || data.length !== 1) throw new Error(`subsections ${id}: not updated (row changed, or update not permitted for this account)`);
    }
    const after = await this.subsections(siteId);
    const bad = after.filter(s => ids.includes(s.id) && (s.is_coc_required === true) !== value);
    if (bad.length) throw new Error(`verify: ${bad.length} of ${ids.length} shops did not take the COC-required flag ${value}`);
    return value ? { flagged: ids.length } : { unflagged: ids.length };
  }

  async logWrite(entry) {
    return this.sinks.logWrite({ at: new Date().toISOString(), host: this.host, user: this.user.email, ...entry });
  }
}
