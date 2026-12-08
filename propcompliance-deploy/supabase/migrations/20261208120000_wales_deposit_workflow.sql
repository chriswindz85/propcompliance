-- PropCompliance: Welsh occupation-deposit workflow
-- Renting Homes (Wales) Act 2016 s.45 and SI 2022/250 (required information).
--
-- ADDITIVE ONLY. Adds columns, tables, functions, policies, a trigger and two views.
-- Does not drop, rename or retype anything, and does not change any existing value.
-- The only write to existing rows sets the NEW deposit_needs_review flag on rows whose
-- (previously unused) deposit_date already holds a value of unknown meaning.
--
-- Status is derived here, in one place (tenancy_deposit_status / deposit_recipient_status),
-- from stored facts only. There is no manual "done" switch and a certificate upload is not
-- an input to the status.
--
-- NOT YET APPLIED TO PRODUCTION. Review first.

begin;

-- ── 1. Tenancy-level facts ───────────────────────────────────────────────────
alter table public.tenancies
  add column if not exists deposit_taken text,
  add column if not exists deposit_protected_date date,
  add column if not exists deposit_landlord_company_id uuid references public.companies(id) on delete set null,
  add column if not exists deposit_landlord_other text,
  add column if not exists deposit_recipients_complete boolean not null default false,
  add column if not exists deposit_cert_path text,
  add column if not exists deposit_cert_name text,
  add column if not exists deposit_needs_review boolean not null default false,
  add column if not exists deposit_review_note text;

alter table public.tenancies
  add constraint tenancies_deposit_taken_check
    check (deposit_taken is null or deposit_taken in ('yes','no')),
  add constraint tenancies_deposit_one_landlord_check
    check (deposit_landlord_company_id is null or nullif(btrim(deposit_landlord_other),'') is null);

comment on column public.tenancies.deposit_date is
  'Date the occupation deposit was FIRST paid to the landlord or their agent (day 1 of the 30-day period). '
  'Not the move-in date and not the date an agent passed it on. NULL = unknown. '
  'Values present before 2026-12-08 had no defined meaning and are flagged via deposit_needs_review.';
comment on column public.tenancies.deposit_taken is
  'yes / no (explicitly confirmed no deposit) / NULL (not recorded yet). Never inferred.';
comment on column public.tenancies.deposit_protected_date is
  'Date the authorised scheme''s initial requirements were complied with (deposit protected).';
comment on column public.tenancies.deposit_landlord_company_id is
  'Legal landlord as named on the occupation contract, confirmed by a person. Never copied from the property''s current company.';
comment on column public.tenancies.deposit_landlord_other is
  'Legal landlord name when it is not one of the companies in the app.';
comment on column public.tenancies.deposit_recipients_complete is
  'Person has confirmed the recipient list includes every joint contract-holder and every person who paid on their behalf. Reset automatically when the list changes.';
comment on column public.tenancies.deposit_cert_path is
  'Scheme protection certificate (storage path). Kept separate from evidence of service; does not affect status.';

-- Flag legacy values: deposit_date was never written by the app, so its meaning is unknown.
update public.tenancies
   set deposit_needs_review = true,
       deposit_review_note  = 'deposit_date was set before the deposit section existed; confirm it is the date the deposit was first paid to the landlord or agent'
 where deposit_date is not null
   and deposit_needs_review = false;

-- ── 2. Helper functions (security definer, like the existing can_access_* ones) ──
create or replace function public.can_access_tenancy(tid uuid)
returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.tenancies t where t.id = tid and public.can_access_property(t.property_id));
$$;

-- Landlord company must be in the same organisation as the property's company.
create or replace function public.deposit_landlord_ok(prop uuid, comp uuid)
returns boolean language sql stable security definer set search_path to 'public' as $$
  select comp is null or exists (
    select 1 from public.properties p
    join public.companies pc on pc.id = p.company_id
    join public.companies lc on lc.id = comp
    where p.id = prop and lc.organisation_id = pc.organisation_id);
$$;

-- Deposit files live at <property_id>/deposit/<tenancy_id>/... so the existing
-- can_access_doc() storage policy (first folder = property) protects them.
create or replace function public.deposit_path_ok(tid uuid, path text)
returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.tenancies t
    where t.id = tid
      and split_part(path,'/',1) = t.property_id::text
      and split_part(path,'/',2) = 'deposit'
      and split_part(path,'/',3) = t.id::text);
$$;

-- "Today" in Wales, date only.
create or replace function public.deposit_today()
returns date language sql stable as $$ select (now() at time zone 'Europe/London')::date $$;

-- Extra guard on tenancies (RESTRICTIVE: adds to the existing tenancies_policy, never loosens it).
create policy tenancies_deposit_guard on public.tenancies as restrictive for all to authenticated
  using (true)
  with check (
    public.deposit_landlord_ok(property_id, deposit_landlord_company_id)
    and (deposit_cert_path is null or (
          split_part(deposit_cert_path,'/',1) = property_id::text
      and split_part(deposit_cert_path,'/',2) = 'deposit'
      and split_part(deposit_cert_path,'/',3) = id::text))
  );

-- ── 3. Recipients (each joint contract-holder and each person who paid on their behalf) ──
create table if not exists public.deposit_recipients (
  id uuid primary key default gen_random_uuid(),
  tenancy_id uuid not null references public.tenancies(id) on delete cascade,
  name text not null check (btrim(name) <> ''),
  role text not null check (role in ('contract_holder','paid_on_behalf')),
  given_date date,
  given_method text check (given_method is null or given_method in ('in_person','post','email','other')),
  given_method_note text,
  created_at timestamptz not null default now(),
  unique (id, tenancy_id),
  check (given_method is distinct from 'other' or nullif(btrim(given_method_note),'') is not null)
);
create index if not exists deposit_recipients_tenancy_idx on public.deposit_recipients(tenancy_id);

-- ── 4. Evidence of service (what was sent and to whom). One file may cover several people. ──
create table if not exists public.deposit_evidence (
  id uuid primary key default gen_random_uuid(),
  tenancy_id uuid not null references public.tenancies(id) on delete cascade,
  doc_path text not null,
  doc_name text not null,
  description text,
  has_required_info_signed boolean not null default false,     -- required information incl. landlord's signed certificate (SI 2022/250 reg 3)
  has_scheme_explanatory_info boolean not null default false,  -- scheme administrator's explanatory information (leaflet / terms)
  created_at timestamptz not null default now(),
  unique (id, tenancy_id)
);
create index if not exists deposit_evidence_tenancy_idx on public.deposit_evidence(tenancy_id);

create table if not exists public.deposit_evidence_recipients (
  evidence_id uuid not null,
  recipient_id uuid not null,
  tenancy_id uuid not null,
  primary key (evidence_id, recipient_id),
  -- composite keys force evidence and recipient to belong to the SAME tenancy
  foreign key (evidence_id, tenancy_id) references public.deposit_evidence(id, tenancy_id) on delete cascade,
  foreign key (recipient_id, tenancy_id) references public.deposit_recipients(id, tenancy_id) on delete cascade
);
create index if not exists deposit_evidence_recipients_recipient_idx on public.deposit_evidence_recipients(recipient_id);

alter table public.deposit_recipients enable row level security;
alter table public.deposit_evidence enable row level security;
alter table public.deposit_evidence_recipients enable row level security;

create policy deposit_recipients_policy on public.deposit_recipients for all to authenticated
  using (public.can_access_tenancy(tenancy_id))
  with check (public.can_access_tenancy(tenancy_id));
create policy deposit_evidence_policy on public.deposit_evidence for all to authenticated
  using (public.can_access_tenancy(tenancy_id))
  with check (public.can_access_tenancy(tenancy_id) and public.deposit_path_ok(tenancy_id, doc_path));
create policy deposit_evidence_recipients_policy on public.deposit_evidence_recipients for all to authenticated
  using (public.can_access_tenancy(tenancy_id))
  with check (public.can_access_tenancy(tenancy_id));

revoke all on public.deposit_recipients, public.deposit_evidence, public.deposit_evidence_recipients from anon;
grant select, insert, update, delete on public.deposit_recipients, public.deposit_evidence, public.deposit_evidence_recipients to authenticated;

-- Any change to who is on the list means it must be confirmed complete again.
create or replace function public.deposit_recipients_changed()
returns trigger language plpgsql set search_path to 'public' as $$
begin
  update public.tenancies set deposit_recipients_complete = false
   where id in (coalesce(new.tenancy_id, old.tenancy_id), coalesce(old.tenancy_id, new.tenancy_id))
     and deposit_recipients_complete;
  return null;
end $$;
create trigger deposit_recipients_reset_complete
  after insert or delete or update of name, role, tenancy_id on public.deposit_recipients
  for each row execute function public.deposit_recipients_changed();

-- ── 5. Derived status (single source of truth) ──────────────────────────────────
create or replace view public.deposit_recipient_status with (security_invoker = true) as
select r.id as recipient_id, r.tenancy_id, r.role, r.given_date, r.given_method,
  count(e.id)::int as evidence_files,
  coalesce(bool_or(e.has_required_info_signed), false) as evidence_required_info,
  coalesce(bool_or(e.has_scheme_explanatory_info), false) as evidence_scheme_info,
  (r.given_date is not null and r.given_method is not null
     and coalesce(bool_or(e.has_required_info_signed), false)
     and coalesce(bool_or(e.has_scheme_explanatory_info), false)) as ready,
  array_remove(array[
    case when r.given_date is null then 'Date given not recorded' end,
    case when r.given_method is null then 'How it was given not recorded' end,
    case when count(e.id) = 0 then 'No evidence file linked to this person' end,
    case when count(e.id) > 0 and not coalesce(bool_or(e.has_required_info_signed), false)
         then 'No linked evidence shows the signed required information' end,
    case when count(e.id) > 0 and not coalesce(bool_or(e.has_scheme_explanatory_info), false)
         then 'No linked evidence shows the scheme''s explanatory information' end
  ], null) as missing
from public.deposit_recipients r
left join public.deposit_evidence_recipients l on l.recipient_id = r.id
left join public.deposit_evidence e on e.id = l.evidence_id
group by r.id;

create or replace view public.tenancy_deposit_status with (security_invoker = true) as
with rs as (
  select tenancy_id,
    count(*)::int as n,
    (count(*) filter (where role = 'contract_holder'))::int as n_ch,
    (count(*) filter (where ready))::int as n_ready,
    max(given_date) as max_given, min(given_date) as min_given,
    bool_or(given_date > public.deposit_today()) as future_given
  from public.deposit_recipient_status group by tenancy_id
),
b as (
  select t.id as tenancy_id, t.property_id, t.deposit_taken,
    t.deposit_date as paid, t.deposit_protected_date as prot,
    t.deposit_needs_review as legacy, t.deposit_recipients_complete as listed,
    (t.deposit_landlord_company_id is not null or nullif(btrim(t.deposit_landlord_other),'') is not null) as landlord_ok,
    (t.deposit_amount is not null or t.deposit_date is not null or t.deposit_protected_date is not null) as has_details,
    coalesce(rs.n,0) as n, coalesce(rs.n_ch,0) as n_ch, coalesce(rs.n_ready,0) as n_ready,
    rs.max_given, rs.min_given, coalesce(rs.future_given,false) as future_given,
    public.deposit_today() as today,
    t.deposit_date + 29 as deadline          -- payment day is day 1, so day 30 = +29
  from public.tenancies t left join rs on rs.tenancy_id = t.id
),
c as (
  select b.*,
    array_remove(array[
      case when legacy then 'Payment date was recorded before this section existed and has not been confirmed' end,
      case when deposit_taken = 'no' and (has_details or n > 0) then 'Marked as no deposit, but deposit details or recipients are recorded' end,
      case when deposit_taken = 'yes' and paid < date '2022-12-01' then 'Deposit paid before 1 December 2022: transitional rules may apply' end,
      case when deposit_taken = 'yes' and paid > today then 'Payment date is in the future' end,
      case when deposit_taken = 'yes' and prot < paid then 'Protection date is before the payment date' end,
      case when deposit_taken = 'yes' and min_given < paid then 'A date given is before the payment date' end,
      case when deposit_taken = 'yes' and prot > today then 'Protection date is in the future' end,
      case when deposit_taken = 'yes' and future_given then 'A date given is in the future' end
    ], null) as review_reasons,
    (prot is not null and landlord_ok and listed and n > 0 and n_ch > 0 and n_ready = n) as all_recorded
  from b
)
select tenancy_id, property_id,
  case
    when deposit_taken is null then 'not_recorded'
    when cardinality(review_reasons) > 0 then 'manual_review'
    when deposit_taken = 'no' then 'no_deposit'
    when paid is null then 'payment_date_unknown'
    when all_recorded then case when prot > deadline or max_given > deadline then 'recorded_late' else 'recorded_on_time' end
    when today > deadline then 'overdue'
    else 'open'
  end as status,
  case when deposit_taken = 'yes' and paid is not null then deadline end as deadline,
  case when deposit_taken = 'yes' and paid is not null then (deadline - today) end as days_left,
  prot as protected_date, max_given as last_given_date,
  case when deposit_taken = 'yes' then array_remove(array[
    case when not landlord_ok then 'Landlord on the contract not confirmed' end,
    case when paid is null then 'Payment date not recorded' end,
    case when prot is null then 'Protection date not recorded' end,
    case when n = 0 then 'No recipients recorded' end,
    case when n > 0 and n_ch = 0 then 'No contract-holder in the recipient list' end,
    case when not listed then 'Recipient list not confirmed as complete' end,
    case when n_ready < n then (n - n_ready)::text || ' recipient(s) still missing service details or evidence' end
  ], null) else '{}'::text[] end as missing,
  review_reasons
from c;

grant select on public.deposit_recipient_status, public.tenancy_deposit_status to authenticated;
revoke all on public.deposit_recipient_status, public.tenancy_deposit_status from anon;

commit;
