#!/usr/bin/env node
// Recovery helper (admin use only, not part of the app).
// Turns a PropCompliance backup file (Settings → Download backup) into SQL that puts rows back.
// Nothing is overwritten: every insert uses ON CONFLICT DO NOTHING, so rows that still exist are left alone.
//
//   node scripts/backup-to-sql.mjs backup.json                    # everything in the backup
//   node scripts/backup-to-sql.mjs backup.json --tenancy <uuid>   # one tenancy + its deposit records (+ its property/company if missing)
//
// Paste the output into the Supabase SQL editor for the RIGHT project, or run it with psql.
// The backup does NOT contain uploaded files, only their paths. See docs/BACKUP_AND_RECOVERY.md.
import { readFileSync } from "node:fs";

const [, , file, flag, tenancyId] = process.argv;
if (!file) { console.error("usage: backup-to-sql.mjs backup.json [--tenancy <uuid>]"); process.exit(2); }
const b = JSON.parse(readFileSync(file, "utf8"));
if (b.app !== "PropCompliance") { console.error("Not a PropCompliance backup."); process.exit(2); }
if ((b.backup_format || 1) < 2) console.error("Note: format-1 backup (before deposit records were included).");

let sel = { companies: b.companies || [], properties: b.properties || [], financials: b.financials || [], checks: b.checks || [],
  tenancies: b.tenancies || [], deposit_recipients: b.deposit_recipients || [], deposit_evidence: b.deposit_evidence || [],
  deposit_evidence_recipients: b.deposit_evidence_recipients || [] };

if (flag === "--tenancy") {
  const t = sel.tenancies.find(x => x.id === tenancyId);
  if (!t) { console.error("Tenancy not found in backup: " + tenancyId); process.exit(1); }
  const p = sel.properties.find(x => x.id === t.property_id);
  sel = {
    companies: p ? sel.companies.filter(c => c.id === p.company_id) : [],
    properties: p ? [p] : [], financials: [], checks: [],
    tenancies: [t],
    deposit_recipients: sel.deposit_recipients.filter(r => r.tenancy_id === t.id),
    deposit_evidence: sel.deposit_evidence.filter(e => e.tenancy_id === t.id),
    deposit_evidence_recipients: sel.deposit_evidence_recipients.filter(l => l.tenancy_id === t.id),
  };
}

const tag = "$pcbk" + Math.random().toString(36).slice(2, 8) + "$";
const lit = rows => tag + JSON.stringify(rows) + tag;
const out = ["-- PropCompliance restore generated " + new Date().toISOString() + " from backup exported " + b.exported_at, "begin;"];
const order = ["companies", "properties", "financials", "checks", "tenancies", "deposit_recipients", "deposit_evidence", "deposit_evidence_recipients"];
for (const tbl of order) {
  const rows = sel[tbl];
  if (!rows.length) continue;
  // Only the columns present in the backup are inserted, so columns added later get their normal defaults.
  const cols = [...new Set(rows.flatMap(r => Object.keys(r)))].filter(c => /^[a-z_][a-z0-9_]*$/.test(c)).map(c => `"${c}"`).join(",");
  out.push(`insert into public.${tbl} (${cols}) select ${cols} from json_populate_recordset(null::public.${tbl}, ${lit(rows)}::json) on conflict do nothing;`);
}
// Adding recipients automatically clears "list confirmed complete" (by design); put back the confirmed value from the backup.
if (sel.tenancies.length && sel.deposit_recipients.length) {
  out.push(`update public.tenancies t set deposit_recipients_complete = b.deposit_recipients_complete from json_populate_recordset(null::public.tenancies, ${lit(sel.tenancies.map(t => ({ id: t.id, deposit_recipients_complete: !!t.deposit_recipients_complete })))}::json) b where t.id = b.id;`);
}
out.push("commit;");
const files = (b.files || []).filter(f => flag !== "--tenancy" || [sel.tenancies[0]?.id, ...sel.deposit_evidence.map(e => e.id)].includes(f.row));
out.push("-- Files referenced (check each still exists in Storage, bucket property-documents):");
for (const f of files) out.push(`--   ${f.kind}: ${f.path}  (${f.name})`);
console.log(out.join("\n"));
