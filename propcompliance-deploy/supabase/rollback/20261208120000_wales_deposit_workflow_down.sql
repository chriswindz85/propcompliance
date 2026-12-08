-- ROLLBACK for supabase/migrations/20261208120000_wales_deposit_workflow.sql
-- Use only if the deposit release has to be undone. Roll the APP back first (Netlify: publish the previous deploy),
-- then run this. It refuses to run if any deposit information has been entered, so nothing is lost by accident:
-- in that case take a backup (Settings → Download backup) and decide deliberately what to do with that data.
-- deposit_date and the other columns that existed before are left exactly as they are.

begin;

do $$
begin
  if exists (select 1 from public.deposit_recipients)
     or exists (select 1 from public.deposit_evidence)
     or exists (select 1 from public.tenancies
                where deposit_taken is not null or deposit_protected_date is not null
                   or deposit_landlord_company_id is not null or nullif(btrim(deposit_landlord_other),'') is not null
                   or deposit_cert_path is not null or deposit_recipients_complete
                   or (deposit_needs_review = false and deposit_review_note is not null))
  then
    raise exception 'Deposit information has been entered since the release. Back it up and remove it deliberately before rolling back.';
  end if;
end $$;

drop view if exists public.tenancy_deposit_status;
drop view if exists public.deposit_recipient_status;
drop trigger if exists deposit_recipients_reset_complete on public.deposit_recipients;
drop table if exists public.deposit_evidence_recipients;
drop table if exists public.deposit_evidence;
drop table if exists public.deposit_recipients;
drop function if exists public.deposit_recipients_changed();
drop policy if exists tenancies_deposit_guard on public.tenancies;
drop function if exists public.deposit_today();
drop function if exists public.deposit_path_ok(uuid, text);
drop function if exists public.deposit_landlord_ok(uuid, uuid);
drop function if exists public.can_access_tenancy(uuid);

alter table public.tenancies
  drop constraint if exists tenancies_deposit_taken_check,
  drop constraint if exists tenancies_deposit_one_landlord_check,
  drop column if exists deposit_taken,
  drop column if exists deposit_protected_date,
  drop column if exists deposit_landlord_company_id,
  drop column if exists deposit_landlord_other,
  drop column if exists deposit_recipients_complete,
  drop column if exists deposit_cert_path,
  drop column if exists deposit_cert_name,
  drop column if exists deposit_needs_review,
  drop column if exists deposit_review_note;

comment on column public.tenancies.deposit_date is null;

commit;
