// Rollback test: migration up then down leaves the structure exactly as before and keeps existing values;
// the rollback refuses to run once deposit information has been entered. Fictional data only.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const UP = readFileSync(join(root, "supabase/migrations/20261208120000_wales_deposit_workflow.sql"), "utf8");
const DOWN = readFileSync(join(root, "supabase/rollback/20261208120000_wales_deposit_workflow_down.sql"), "utf8");
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) { pass++; console.log("  ✓ " + n); } else { fail++; console.log("  ✗ " + n + (x !== undefined ? "  → " + JSON.stringify(x).slice(0, 300) : "")); } };
const opts = { parsers: { 1082: v => v, 1114: v => v, 1184: v => v } };

async function fresh() {
  const db = new PGlite(opts);
  await db.exec(readFileSync(join(here, "base_schema.sql"), "utf8"));
  const o = (await db.query(`insert into organisations(name) values ('Fictional Org') returning id`)).rows[0].id;
  const c = (await db.query(`insert into companies(organisation_id,name) values ($1,'Example Ltd') returning id`, [o])).rows[0].id;
  const p = (await db.query(`insert into properties(company_id,address) values ($1,'1 Fiction Way') returning id`, [c])).rows[0].id;
  await db.query(`insert into tenancies(property_id,tenant_name,deposit_amount,deposit_scheme,deposit_ref,deposit_date) values ($1,'Legacy Example',700,'TDS','REF1','2026-03-02'),($1,'Plain Example',null,null,null,null)`, [p]);
  return db;
}
const catalog = async db => ({
  cols: (await db.query(`select table_name, column_name, data_type, is_nullable, column_default from information_schema.columns where table_schema='public' order by 1,2`)).rows,
  tables: (await db.query(`select table_name, table_type from information_schema.tables where table_schema='public' order by 1`)).rows,
  pols: (await db.query(`select tablename, policyname, permissive, cmd, qual, with_check from pg_policies order by 1,2`)).rows,
  fns: (await db.query(`select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' order by 1`)).rows,
  cons: (await db.query(`select conrelid::regclass::text t, conname from pg_constraint where connamespace='public'::regnamespace order by 1,2`)).rows,
  trg: (await db.query(`select tgrelid::regclass::text t, tgname from pg_trigger where not tgisinternal order by 1,2`)).rows,
  comment: (await db.query(`select col_description('public.tenancies'::regclass, (select attnum from pg_attribute where attrelid='public.tenancies'::regclass and attname='deposit_date')) c`)).rows,
});
const data = async db => (await db.query(`select id, property_id, tenant_name, deposit_amount, deposit_scheme, deposit_ref, deposit_date, start_date from tenancies order by id`)).rows;

console.log("\nRollback");
let db = await fresh();
const cat0 = await catalog(db), data0 = await data(db);
await db.exec(UP);
ok((await db.query(`select count(*)::int n from tenancies where deposit_needs_review`)).rows[0].n === 1, "after migration the legacy row is flagged");
await db.exec(DOWN);
ok(JSON.stringify(await catalog(db)) === JSON.stringify(cat0), "after rollback the structure is exactly as before the migration");
ok(JSON.stringify(await data(db)) === JSON.stringify(data0), "after rollback existing tenancy values (incl. deposit_date) are unchanged");
await db.exec(UP);
ok(true, "migration can be applied again after a rollback");

db = await fresh();
await db.exec(UP);
const t = (await db.query(`select id from tenancies where tenant_name='Plain Example'`)).rows[0].id;
await db.query(`update tenancies set deposit_taken='no' where id=$1`, [t]);
let refused = false; try { await db.exec(DOWN); } catch (e) { refused = /Deposit information has been entered/.test(e.message); await db.exec("rollback"); }
ok(refused, "rollback refuses once deposit information has been entered");
ok((await db.query(`select count(*)::int n from information_schema.tables where table_name='deposit_recipients'`)).rows[0].n === 1, "…and nothing was dropped");

db = await fresh();
await db.exec(UP);
await db.query(`insert into deposit_recipients(tenancy_id,name,role) select id,'Someone','contract_holder' from tenancies limit 1`);
refused = false; try { await db.exec(DOWN); } catch (e) { refused = /Deposit information has been entered/.test(e.message); await db.exec("rollback"); }
ok(refused, "rollback refuses when a recipient exists");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
