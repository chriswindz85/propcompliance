// Deposit workflow tests. Fictional data only, in a throwaway in-memory Postgres (PGlite).
// Run:  npm run test:deposit
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const BASE = readFileSync(join(here, "base_schema.sql"), "utf8");
const MIGRATION = readFileSync(join(here, "../../supabase/migrations/20261208120000_wales_deposit_workflow.sql"), "utf8");
const TODAY = "2027-02-15"; // fixed "today" for date maths

let pass = 0, fail = 0;
const ok = (cond, name, extra) => { if (cond) { pass++; console.log("  ✓ " + name); } else { fail++; console.log("  ✗ " + name + (extra !== undefined ? "  → " + JSON.stringify(extra) : "")); } };
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, { got: a, want: b });

const db = new PGlite();
const q = async (sql, params) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
async function as(uid, fn) {
  await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${uid}', false);`);
  try { return await fn(); } finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`); }
}
async function rejects(fn) { try { await fn(); return false; } catch { return true; } }

// ── fictional organisations, companies, users, properties ──
const U_OWNER = "00000000-0000-4000-8000-000000000001"; // owns org 1 (companies A and B)
const U_MEMBER = "00000000-0000-4000-8000-000000000002"; // member of org 1 with access to company A only
const U_OTHER = "00000000-0000-4000-8000-000000000003"; // owns a different org (company C)

await db.exec(BASE);
const O1 = (await one(`insert into organisations(name) values ('Fictional Org One') returning id`)).id;
const O2 = (await one(`insert into organisations(name) values ('Fictional Org Two') returning id`)).id;
await q(`insert into organisation_members(organisation_id,user_id,role) values ($1,$2,'owner'),($1,$3,'member'),($4,$5,'owner')`, [O1, U_OWNER, U_MEMBER, O2, U_OTHER]);
const CA = (await one(`insert into companies(organisation_id,name) values ($1,'Example Homes A Ltd') returning id`, [O1])).id;
const CB = (await one(`insert into companies(organisation_id,name) values ($1,'Example Homes B Ltd') returning id`, [O1])).id;
const CC = (await one(`insert into companies(organisation_id,name) values ($1,'Other Org C Ltd') returning id`, [O2])).id;
await q(`insert into company_access(company_id,user_id) values ($1,$2)`, [CA, U_MEMBER]);
const PA = (await one(`insert into properties(company_id,address) values ($1,'1 Test Street, Testville') returning id`, [CA])).id;
const PB = (await one(`insert into properties(company_id,address) values ($1,'2 Sample Road, Sampleton') returning id`, [CB])).id;
const PC = (await one(`insert into properties(company_id,address) values ($1,'3 Demo Lane, Demotown') returning id`, [CC])).id;

// Pre-migration rows: one with a legacy deposit_date of unknown meaning, one ordinary.
const T_LEGACY = (await one(`insert into tenancies(property_id,tenant_name,deposit_amount,deposit_scheme,deposit_date,start_date) values ($1,'Legacy Person','650','TDS','2026-01-04','2026-01-10') returning id`, [PA])).id;
const T_OLD = (await one(`insert into tenancies(property_id,tenant_name,rent_amount,start_date) values ($1,'Old Person',700,'2025-06-01') returning id`, [PB])).id;
const before = await q(`select * from tenancies order by id`);

console.log("\nMigration");
await db.exec(MIGRATION);
ok(true, "migration applies cleanly on the production-shaped schema");
const after = await q(`select id,property_id,tenant_id,start_date,end_date,rent_amount,rent_frequency,deposit_amount,deposit_scheme,deposit_ref,deposit_date,break_clause,notes,doc_link,created_at,tenant_name,tenant_email,tenant_phone from tenancies order by id`);
eq(after, before, "existing tenancy values unchanged");
const leg = await one(`select deposit_needs_review, deposit_taken from tenancies where id=$1`, [T_LEGACY]);
eq([leg.deposit_needs_review, leg.deposit_taken], [true, null], "legacy deposit_date row flagged for review, deposit_taken NOT inferred");
eq((await one(`select deposit_needs_review from tenancies where id=$1`, [T_OLD])).deposit_needs_review, false, "row without deposit_date not flagged");

// real "today" is the London date
const realToday = (await one(`select deposit_today()::text d`)).d;
const londonNow = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
eq(realToday, londonNow, "deposit_today() is today's date in Europe/London");
await db.exec(`create or replace function public.deposit_today() returns date language sql stable as $$ select date '${TODAY}' $$;`);

// ── helpers (run as the owner, through RLS) ──
async function tenancy(fields = {}, prop = PA) {
  const cols = ["property_id", "tenant_name", ...Object.keys(fields)];
  const vals = [prop, "Fictional Tenant", ...Object.values(fields)];
  return (await one(`insert into tenancies(${cols.join(",")}) values (${cols.map((_, i) => "$" + (i + 1)).join(",")}) returning id`, vals)).id;
}
const recip = async (tid, name, role, given_date = null, given_method = null) =>
  (await one(`insert into deposit_recipients(tenancy_id,name,role,given_date,given_method) values ($1,$2,$3,$4,$5) returning id`, [tid, name, role, given_date, given_method])).id;
async function evidence(tid, prop, recipients, ri = true, si = true) {
  const e = (await one(`insert into deposit_evidence(tenancy_id,doc_path,doc_name,description,has_required_info_signed,has_scheme_explanatory_info) values ($1,$2,'pack.pdf','Fictional email with pack',$3,$4) returning id`,
    [tid, `${prop}/deposit/${tid}/evidence/1-pack.pdf`, ri, si])).id;
  for (const r of recipients) await q(`insert into deposit_evidence_recipients(evidence_id,recipient_id,tenancy_id) values ($1,$2,$3)`, [e, r, tid]);
  return e;
}
const confirmList = (tid) => q(`update tenancies set deposit_recipients_complete=true where id=$1`, [tid]);
const status = (tid) => one(`select status, deadline::text, days_left, missing, review_reasons from tenancy_deposit_status where tenancy_id=$1`, [tid]);
// fully recorded deposit with one contract-holder
async function fullyRecorded(paid, prot, given) {
  const t = await tenancy({ deposit_taken: "yes", deposit_date: paid, deposit_protected_date: prot, deposit_landlord_company_id: CA, deposit_amount: 500 });
  const r = await recip(t, "Alex Example", "contract_holder", given, "email");
  await evidence(t, PA, [r]);
  await confirmList(t);
  return t;
}

await as(U_OWNER, async () => {
  console.log("\nBasic states");
  eq((await status(await tenancy())).status, "not_recorded", "nothing recorded → not_recorded (no inference)");
  eq((await status(await tenancy({ deposit_taken: "no" }))).status, "no_deposit", "explicit 'no deposit' → no_deposit");
  eq((await status(await tenancy({ deposit_taken: "no", deposit_amount: 400 }))).status, "manual_review", "'no deposit' but an amount recorded → manual_review");
  const tu = await tenancy({ deposit_taken: "yes", deposit_amount: 500 });
  const su = await status(tu);
  eq([su.status, su.deadline], ["payment_date_unknown", null], "payment date unknown → payment_date_unknown, no deadline guessed");
  ok(su.missing.includes("Payment date not recorded"), "unknown date listed as missing");
  const tStart = await tenancy({ deposit_taken: "yes", start_date: "2027-01-01", deposit_amount: 500 });
  eq((await status(tStart)).status, "payment_date_unknown", "move-in date is NOT used as the payment date");

  console.log("\nDay 30 vs day 31 (paid 1 Jan 2027 = day 1)");
  const t30 = await fullyRecorded("2027-01-01", "2027-01-30", "2027-01-30");
  const s30 = await status(t30);
  eq([s30.status, s30.deadline], ["recorded_on_time", "2027-01-30"], "protected and served on day 30 → recorded_on_time, deadline 30 Jan");
  eq((await status(await fullyRecorded("2027-01-01", "2027-01-31", "2027-01-10"))).status, "recorded_late", "protected on day 31 → recorded_late");
  eq((await status(await fullyRecorded("2027-01-01", "2027-01-05", "2027-01-31"))).status, "recorded_late", "served on day 31 → recorded_late");

  console.log("\nOpen vs overdue (today = 15 Feb 2027)");
  const so = await status(await tenancy({ deposit_taken: "yes", deposit_date: "2027-01-17", deposit_landlord_company_id: CA }));
  eq([so.status, so.deadline, so.days_left], ["open", "2027-02-15", 0], "paid 17 Jan → deadline today, still open, 0 days left");
  const sv = await status(await tenancy({ deposit_taken: "yes", deposit_date: "2027-01-16", deposit_landlord_company_id: CA }));
  eq([sv.status, sv.deadline, sv.days_left], ["overdue", "2027-02-14", -1], "paid 16 Jan → deadline yesterday, overdue");
  // protected late, service still missing, past deadline → overdue (not 'recorded')
  eq((await status(await tenancy({ deposit_taken: "yes", deposit_date: "2027-01-01", deposit_protected_date: "2027-02-03", deposit_landlord_company_id: CA }))).status, "overdue", "late protection with service missing → overdue");

  console.log("\nJoint contract-holders + third-party payer");
  const tj = await tenancy({ deposit_taken: "yes", deposit_date: "2027-02-01", deposit_protected_date: "2027-02-03", deposit_landlord_company_id: CA, deposit_amount: 900 });
  const r1 = await recip(tj, "Jo Example", "contract_holder", "2027-02-04", "email");
  const r2 = await recip(tj, "Sam Example", "contract_holder", "2027-02-04", "email");
  const r3 = await recip(tj, "Pat Guarantor", "paid_on_behalf"); // missing date, method, evidence
  await evidence(tj, PA, [r1, r2]); // ONE file covering both contract-holders
  await confirmList(tj);
  const sj = await status(tj);
  eq(sj.status, "open", "third-party payer missing → still open, not recorded");
  ok(sj.missing.includes("1 recipient(s) still missing service details or evidence"), "missing payer counted", sj.missing);
  const rs = await q(`select recipient_id, ready, missing from deposit_recipient_status where tenancy_id=$1`, [tj]);
  eq(rs.filter(r => r.ready).length, 2, "one shared evidence file makes both contract-holders ready");
  eq(rs.find(r => r.recipient_id === r3).missing, ["Date given not recorded", "How it was given not recorded", "No evidence file linked to this person"], "payer's missing items listed");
  // payer served but the only linked evidence lacks the scheme's explanatory information
  await q(`update deposit_recipients set given_date='2027-02-05', given_method='post' where id=$1`, [r3]);
  await evidence(tj, PA, [r3], true, false);
  eq((await status(tj)).status, "open", "evidence without the scheme's explanatory information doesn't count");
  await evidence(tj, PA, [r3], false, true);
  eq((await status(tj)).status, "recorded_on_time", "once payer is covered by both items → recorded_on_time");
  eq((await one(`select deposit_recipients_complete c from tenancies where id=$1`, [tj])).c, true, "evidence changes don't reset the confirmed list");
  await recip(tj, "Late Addition", "contract_holder");
  eq((await one(`select deposit_recipients_complete c from tenancies where id=$1`, [tj])).c, false, "adding a recipient resets 'list complete' confirmation");
  eq((await status(tj)).status, "open", "…and status drops back to open");

  console.log("\nThings that must never count as done");
  const tc = await tenancy({ deposit_taken: "yes", deposit_date: "2027-02-01", deposit_protected_date: "2027-02-02", deposit_landlord_company_id: CA });
  await q(`update tenancies set deposit_cert_path=$2, deposit_cert_name='cert.pdf' where id=$1`, [tc, `${PA}/deposit/${tc}/certificate/1-cert.pdf`]);
  await confirmList(tc); // confirmed "complete" with nobody on it
  const sc = await status(tc);
  eq(sc.status, "open", "certificate + protection date but no service → open");
  ok(sc.missing.includes("No recipients recorded"), "blank recipient list flagged even when 'confirmed complete'", sc.missing);
  const tn = await tenancy({ deposit_taken: "yes", deposit_date: "2027-02-01", deposit_protected_date: "2027-02-02", deposit_landlord_company_id: CA });
  const rn = await recip(tn, "No Evidence", "contract_holder", "2027-02-03", "in_person");
  await confirmList(tn);
  eq((await status(tn)).status, "open", "served date + method but no evidence → open");
  const tp = await tenancy({ deposit_taken: "yes", deposit_date: "2027-02-01", deposit_protected_date: "2027-02-02", deposit_landlord_company_id: CA });
  const rp = await recip(tp, "Payer Only", "paid_on_behalf", "2027-02-03", "email");
  await evidence(tp, PA, [rp]); await confirmList(tp);
  eq((await status(tp)).status, "open", "no contract-holder on the list → open");
  const tl = await tenancy({ deposit_taken: "yes", deposit_date: "2027-02-01", deposit_protected_date: "2027-02-02" });
  const rl = await recip(tl, "Landlord Unknown", "contract_holder", "2027-02-03", "email");
  await evidence(tl, PA, [rl]); await confirmList(tl);
  const sl = await status(tl);
  ok(sl.status === "open" && sl.missing.includes("Landlord on the contract not confirmed"), "landlord not confirmed → open", sl);
  ok(await rejects(() => q(`insert into deposit_recipients(tenancy_id,name,role,given_method) values ($1,'X','contract_holder','other')`, [tl])), "'other' method without a note is rejected");

  console.log("\nManual review (legacy / transitional / impossible dates)");
  await q(`update tenancies set deposit_taken='yes' where id=$1`, [T_LEGACY]);
  const sg = await status(T_LEGACY);
  ok(sg.status === "manual_review" && sg.review_reasons[0].startsWith("Payment date was recorded before"), "legacy deposit_date → manual_review", sg);
  eq((await status(await fullyRecorded("2022-11-20", "2022-11-25", "2022-11-25"))).status, "manual_review", "paid before 1 Dec 2022 → manual_review (transitional)");
  eq((await status(await fullyRecorded("2027-01-10", "2027-01-05", "2027-01-12"))).status, "manual_review", "protected before payment → manual_review");
  eq((await status(await fullyRecorded("2027-02-01", "2027-02-02", "2027-03-01"))).status, "manual_review", "date given in the future → manual_review");

  console.log("\nLandlord and file-path guards");
  ok(await rejects(() => q(`update tenancies set deposit_landlord_company_id=$2 where id=$1`, [tl, CC])), "can't set landlord to another organisation's company");
  await q(`update tenancies set deposit_landlord_company_id=$2 where id=$1`, [tl, CB]);
  ok(true, "can set landlord to another company in the same organisation (e.g. contract in a different company's name)");
  ok(await rejects(() => q(`update tenancies set deposit_landlord_company_id=$2, deposit_landlord_other='Someone' where id=$1`, [tl, CA])), "can't record both a company and an 'other' landlord");
  ok(await rejects(() => q(`update tenancies set deposit_cert_path=$2 where id=$1`, [tl, `${PB}/deposit/${tl}/certificate/x.pdf`])), "certificate path must sit under this property/tenancy");
  ok(await rejects(() => q(`insert into deposit_evidence(tenancy_id,doc_path,doc_name) values ($1,$2,'x.pdf')`, [tl, `${PB}/deposit/${tl}/evidence/x.pdf`])), "evidence path must sit under this property/tenancy");
  const otherT = await tenancy({ deposit_taken: "yes" });
  const otherR = await recip(otherT, "Someone Else", "contract_holder");
  const eTl = await evidence(tl, PA, []);
  ok(await rejects(() => q(`insert into deposit_evidence_recipients(evidence_id,recipient_id,tenancy_id) values ($1,$2,$3)`, [eTl, otherR, tl])), "evidence can't be linked to a recipient on a different tenancy");
});

console.log("\nCross-company isolation");
const TB = await as(U_OWNER, () => tenancy({ deposit_taken: "yes", deposit_date: "2027-02-01" }, PB));
const RB = await as(U_OWNER, () => recip(TB, "B Tenant", "contract_holder"));
await as(U_OWNER, () => evidence(TB, PB, [RB]));
await q(`insert into storage.objects(bucket_id,name) values ('property-documents',$1),('property-documents',$2)`, [`${PA}/deposit/x/evidence/a.pdf`, `${PB}/deposit/${TB}/evidence/b.pdf`]);
await as(U_MEMBER, async () => {
  const props = (await q(`select distinct property_id from tenancy_deposit_status`)).map(r => r.property_id);
  eq(props, [PA], "member with company A access sees deposit status for company A only");
  eq((await q(`select * from deposit_recipients where tenancy_id=$1`, [TB])).length, 0, "member can't read company B recipients");
  eq((await q(`select * from deposit_evidence where tenancy_id=$1`, [TB])).length, 0, "member can't read company B evidence rows");
  eq((await q(`select * from deposit_recipient_status where tenancy_id=$1`, [TB])).length, 0, "member can't read company B recipient status");
  ok(await rejects(() => q(`insert into deposit_recipients(tenancy_id,name,role) values ($1,'Intruder','contract_holder')`, [TB])), "member can't add a recipient to company B");
  ok(await rejects(() => q(`insert into deposit_evidence(tenancy_id,doc_path,doc_name) values ($1,$2,'x.pdf')`, [TB, `${PB}/deposit/${TB}/evidence/x.pdf`])), "member can't add evidence to company B");
  const upd = await q(`update tenancies set deposit_recipients_complete=true where id=$1 returning id`, [TB]);
  eq(upd.length, 0, "member can't change company B tenancy");
  const files = (await q(`select name from storage.objects`)).map(r => r.name);
  eq(files, [`${PA}/deposit/x/evidence/a.pdf`], "member can only see company A files in storage");
  ok(await rejects(() => q(`insert into storage.objects(bucket_id,name) values ('property-documents',$1)`, [`${PB}/deposit/${TB}/evidence/evil.pdf`])), "member can't upload into company B's folder");
  eq((await q(`select * from checks where property_id=$1`, [PB])).length, 0, "existing checks isolation unchanged");
});
await as(U_OTHER, async () => {
  eq((await q(`select * from tenancy_deposit_status`)).length, 0, "another organisation sees no deposit status");
  eq((await q(`select * from deposit_recipients`)).length, 0, "another organisation sees no recipients");
  eq((await q(`select * from storage.objects`)).length, 0, "another organisation sees no files");
});
await db.exec(`set role anon`);
ok(await rejects(() => q(`select * from deposit_recipients`)), "not-logged-in (anon) role has no access to recipients");
ok(await rejects(() => q(`select * from tenancy_deposit_status`)), "not-logged-in (anon) role has no access to status view");
await db.exec(`reset role`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
