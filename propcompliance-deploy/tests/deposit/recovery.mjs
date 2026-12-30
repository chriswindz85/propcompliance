// Recovery test: fictional data → backup (same shape as the app's "Download backup") → delete → restore with
// scripts/backup-to-sql.mjs → everything (rows, links, status, file references) is back.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) { pass++; console.log("  ✓ " + n); } else { fail++; console.log("  ✗ " + n + (x !== undefined ? "  → " + JSON.stringify(x).slice(0, 400) : "")); } };
const db = new PGlite({ parsers: { 1082: v => v, 1114: v => v, 1184: v => v } });
const q = async (s, p) => (await db.query(s, p)).rows;
const one = async (s, p) => (await q(s, p))[0];
await db.exec(readFileSync(join(here, "base_schema.sql"), "utf8"));
await db.exec(`create table public.financials (id uuid primary key default gen_random_uuid(), property_id uuid references properties(id) on delete cascade, current_value numeric); grant all on public.financials to authenticated;`);
await db.exec(readFileSync(join(root, "supabase/migrations/20261208120000_wales_deposit_workflow.sql"), "utf8"));
await db.exec(`create or replace function public.deposit_today() returns date language sql stable as $$ select date '2027-02-15' $$;`);

const OWNER = "00000000-0000-4000-8000-0000000000aa";
const O = (await one(`insert into organisations(name) values ('Fictional Recovery Org') returning id`)).id;
await q(`insert into organisation_members(organisation_id,user_id,role) values ($1,$2,'owner')`, [O, OWNER]);
const C = (await one(`insert into companies(organisation_id,name) values ($1,'Example Recovery Ltd') returning id`, [O])).id;
const P = (await one(`insert into properties(company_id,address) values ($1,'9 Fiction Row, Testtown') returning id`, [C])).id;
const T = (await one(`insert into tenancies(property_id,tenant_name,deposit_taken,deposit_amount,deposit_scheme,deposit_date,deposit_protected_date,deposit_landlord_company_id,deposit_cert_path,deposit_cert_name)
  values ($1,'Jo and Sam Example','yes',900,'TDS','2027-02-01','2027-02-03',$2,$3,'cert.pdf') returning id`, [P, C, null])).id;
await q(`update tenancies set deposit_cert_path=$2 where id=$1`, [T, `${P}/deposit/${T}/certificate/1-cert.pdf`]);
const r1 = (await one(`insert into deposit_recipients(tenancy_id,name,role,given_date,given_method) values ($1,'Jo Example','contract_holder','2027-02-04','email') returning id`, [T])).id;
const r2 = (await one(`insert into deposit_recipients(tenancy_id,name,role,given_date,given_method) values ($1,'Sam Example','contract_holder','2027-02-04','email') returning id`, [T])).id;
const r3 = (await one(`insert into deposit_recipients(tenancy_id,name,role,given_date,given_method) values ($1,'Pat Payer','paid_on_behalf','2027-02-05','post') returning id`, [T])).id;
const e1 = (await one(`insert into deposit_evidence(tenancy_id,doc_path,doc_name,description,has_required_info_signed,has_scheme_explanatory_info) values ($1,$2,'email.pdf','Email to Jo and Sam',true,true) returning id`, [T, `${P}/deposit/${T}/evidence/1-email.pdf`])).id;
const e2 = (await one(`insert into deposit_evidence(tenancy_id,doc_path,doc_name,description,has_required_info_signed,has_scheme_explanatory_info) values ($1,$2,'post.pdf','Proof of posting to Pat',true,true) returning id`, [T, `${P}/deposit/${T}/evidence/2-post.pdf`])).id;
for (const [e, r] of [[e1, r1], [e1, r2], [e2, r3]]) await q(`insert into deposit_evidence_recipients(evidence_id,recipient_id,tenancy_id) values ($1,$2,$3)`, [e, r, T]);
await q(`update tenancies set deposit_recipients_complete=true where id=$1`, [T]);
for (const n of [`${P}/deposit/${T}/certificate/1-cert.pdf`, `${P}/deposit/${T}/evidence/1-email.pdf`, `${P}/deposit/${T}/evidence/2-post.pdf`])
  await q(`insert into storage.objects(bucket_id,name) values ('property-documents',$1)`, [n]);

const snapshot = async () => ({
  tenancy: await one(`select * from tenancies where id=$1`, [T]),
  recipients: await q(`select * from deposit_recipients where tenancy_id=$1 order by id`, [T]),
  evidence: await q(`select * from deposit_evidence where tenancy_id=$1 order by id`, [T]),
  links: await q(`select * from deposit_evidence_recipients where tenancy_id=$1 order by evidence_id, recipient_id`, [T]),
  status: await one(`select * from tenancy_deposit_status where tenancy_id=$1`, [T]),
});
const before = await snapshot();
console.log("\nRecovery");
ok(before.status.status === "recorded_on_time", "fictional tenancy starts 'recorded on time'", before.status.status);

// Backup exactly as the app builds it (same queries as downloadBackup, run as the signed-in owner).
await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub','${OWNER}',false);`);
const companies = await q(`select * from companies`), properties = await q(`select * from properties`), checks = await q(`select * from checks`);
const financials = await q(`select * from financials`), tenancies = await q(`select * from tenancies`);
const ids = tenancies.map(t => t.id);
const deposit_recipients = await q(`select * from deposit_recipients where tenancy_id = any($1)`, [ids]);
const deposit_evidence = await q(`select * from deposit_evidence where tenancy_id = any($1)`, [ids]);
const deposit_evidence_recipients = await q(`select * from deposit_evidence_recipients where tenancy_id = any($1)`, [ids]);
await db.exec(`reset role`);
const files = [...tenancies.filter(t => t.deposit_cert_path).map(t => ({ bucket: "property-documents", path: t.deposit_cert_path, name: t.deposit_cert_name, kind: "deposit_certificate", row: t.id })),
  ...deposit_evidence.map(e => ({ bucket: "property-documents", path: e.doc_path, name: e.doc_name, kind: "deposit_evidence", row: e.id }))];
const backup = { app: "PropCompliance", backup_format: 2, exported_at: new Date().toISOString(), files_included: false, companies, properties, checks, financials, tenancies, deposit_recipients, deposit_evidence, deposit_evidence_recipients, files };
const dir = mkdtempSync(join(tmpdir(), "pcbk-"));
writeFileSync(join(dir, "backup.json"), JSON.stringify(backup));
ok(backup.deposit_recipients.length === 3 && backup.deposit_evidence.length === 2 && backup.deposit_evidence_recipients.length === 3, "backup contains 3 recipients, 2 evidence records, 3 links");
ok(backup.files.length === 3 && backup.files_included === false, "backup lists 3 stored files but says the files themselves aren't included");

// Disaster: tenancy deleted (cascades to all deposit rows).
await q(`delete from tenancies where id=$1`, [T]);
ok((await q(`select * from deposit_recipients where tenancy_id=$1`, [T])).length === 0, "tenancy delete removed its deposit records");
ok((await q(`select * from storage.objects where name like $1`, [`${P}/deposit/${T}/%`])).length === 3, "files are still in storage (no automatic deletion in this change)");

const run = (args) => execFileSync("node", [join(root, "scripts/backup-to-sql.mjs"), join(dir, "backup.json"), ...args], { encoding: "utf8" });
const sql = run(["--tenancy", T]);
await db.exec(sql);
const after = await snapshot();
ok(JSON.stringify(after) === JSON.stringify(before), "tenancy, recipients, evidence, links and status restored exactly");
ok(after.tenancy.deposit_recipients_complete === true, "'list confirmed complete' restored (not left cleared by the trigger)");
await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub','${OWNER}',false);`);
ok((await q(`select name from storage.objects where name = any($1)`, [backup.files.map(f => f.path)])).length === 3, "owner can reach all 3 restored file references in storage");
await db.exec(`reset role`);
await db.exec(sql);
ok((await q(`select * from deposit_recipients where tenancy_id=$1`, [T])).length === 3, "running the restore twice is harmless (no duplicates)");

// Partial loss: only one recipient deleted → full-backup restore puts back just that row, leaves the rest alone.
await q(`delete from deposit_recipients where id=$1`, [r3]);
await db.exec(run([]));
const after2 = await snapshot();
ok(after2.recipients.length === 3 && after2.links.length === 3, "single deleted recipient and its link restored from a full-backup restore");
ok(after2.status.status === "recorded_on_time", "status back to 'recorded on time'", after2.status.status);

// Old (format 1) backups without deposit columns still restore.
const old = { app: "PropCompliance", exported_at: "2026-11-01T00:00:00Z", companies, properties, checks: [], financials: [],
  tenancies: [{ id: "11111111-1111-4111-8111-111111111111", property_id: P, tenant_name: "Old Format Example", start_date: "2026-01-01" }] };
writeFileSync(join(dir, "old.json"), JSON.stringify(old));
await db.exec(execFileSync("node", [join(root, "scripts/backup-to-sql.mjs"), join(dir, "old.json")], { encoding: "utf8" }));
const o = await one(`select tenant_name, deposit_recipients_complete, deposit_needs_review from tenancies where id='11111111-1111-4111-8111-111111111111'`);
ok(o && o.tenant_name === "Old Format Example" && o.deposit_recipients_complete === false, "format-1 backup restores; new columns take their defaults", o);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
