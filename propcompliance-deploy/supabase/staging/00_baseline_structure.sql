-- STAGING ONLY. Recreates the PropCompliance structure as it is on production (8 Dec 2026),
-- read from production's catalog: tables, constraints, functions, access rules, storage bucket.
-- Contains NO production rows and NO files. The viewing app's tables are left out.
-- Difference from production: id defaults use gen_random_uuid() instead of uuid_generate_v4() (same result).
-- Apply this first, then supabase/migrations/20261208120000_wales_deposit_workflow.sql.

create table public.organisations (id uuid default gen_random_uuid() not null, name text not null, created_at timestamptz default now());
create table public.organisation_members (id uuid default gen_random_uuid() not null, organisation_id uuid, user_id uuid, role text default 'member' not null, created_at timestamptz default now());
create table public.companies (id uuid default gen_random_uuid() not null, organisation_id uuid, name text not null, created_at timestamptz default now());
create table public.company_access (company_id uuid not null, user_id uuid not null, created_at timestamptz default now());
create table public.properties (id uuid default gen_random_uuid() not null, company_id uuid, address text not null, type text default 'BTL' not null, tenants integer default 1, purchase_date date, notes text, created_at timestamptz default now(), lockbox_code text);
create table public.tenants (id uuid default gen_random_uuid() not null, organisation_id uuid, first_name text not null, last_name text not null, email text, phone text, notes text, created_at timestamptz default now());
create table public.tenancies (id uuid default gen_random_uuid() not null, property_id uuid, tenant_id uuid, start_date date, end_date date, rent_amount numeric, rent_frequency text default 'monthly', deposit_amount numeric, deposit_scheme text, deposit_ref text, deposit_date date, break_clause date, notes text, doc_link text, created_at timestamptz default now(), tenant_name text, tenant_email text, tenant_phone text);
create table public.checks (id uuid default gen_random_uuid() not null, property_id uuid, type text not null, due date, doc_link text, notes text, created_at timestamptz default now(), doc_path text, doc_name text);
create table public.financials (id uuid default gen_random_uuid() not null, property_id uuid, purchase_price numeric, current_value numeric, mortgage_balance numeric, monthly_payment numeric, interest_rate numeric, mortgage_renewal date, is_leasehold boolean default false, lease_years_remaining integer, lease_ground_rent numeric, lease_service_charge numeric, lease_freeholder text, lease_next_review date, created_at timestamptz default now());
create table public.invitations (id uuid default gen_random_uuid() not null, organisation_id uuid not null, email text not null, company_ids uuid[] default '{}'::uuid[] not null, invited_by uuid, created_at timestamptz default now(), claimed_at timestamptz, claimed_by uuid);
create table public.data_entry_log (id uuid default gen_random_uuid() not null, created_at timestamptz default now() not null, organisation_id uuid, table_name text not null, row_id uuid, action text not null, old_data jsonb, new_data jsonb, source text, note text);

alter table public.organisations add constraint organisations_pkey primary key (id);
alter table public.organisation_members add constraint organisation_members_pkey primary key (id);
alter table public.companies add constraint companies_pkey primary key (id);
alter table public.company_access add constraint company_access_pkey primary key (company_id, user_id);
alter table public.properties add constraint properties_pkey primary key (id);
alter table public.tenants add constraint tenants_pkey primary key (id);
alter table public.tenancies add constraint tenancies_pkey primary key (id);
alter table public.checks add constraint checks_pkey primary key (id);
alter table public.financials add constraint financials_pkey primary key (id);
alter table public.invitations add constraint invitations_pkey primary key (id);
alter table public.data_entry_log add constraint data_entry_log_pkey primary key (id);
alter table public.organisation_members add constraint organisation_members_organisation_id_user_id_key unique (organisation_id, user_id);
alter table public.financials add constraint financials_property_id_key unique (property_id);
alter table public.data_entry_log add constraint data_entry_log_action_check check (action = any (array['insert','update','delete']));
alter table public.organisation_members add constraint organisation_members_organisation_id_fkey foreign key (organisation_id) references organisations(id) on delete cascade;
alter table public.organisation_members add constraint organisation_members_user_id_fkey foreign key (user_id) references auth.users(id) on delete cascade;
alter table public.companies add constraint companies_organisation_id_fkey foreign key (organisation_id) references organisations(id) on delete cascade;
alter table public.company_access add constraint company_access_company_id_fkey foreign key (company_id) references companies(id) on delete cascade;
alter table public.company_access add constraint company_access_user_id_fkey foreign key (user_id) references auth.users(id) on delete cascade;
alter table public.properties add constraint properties_company_id_fkey foreign key (company_id) references companies(id) on delete cascade;
alter table public.tenants add constraint tenants_organisation_id_fkey foreign key (organisation_id) references organisations(id) on delete cascade;
alter table public.tenancies add constraint tenancies_tenant_id_fkey foreign key (tenant_id) references tenants(id) on delete set null;
alter table public.tenancies add constraint tenancies_property_id_fkey foreign key (property_id) references properties(id) on delete cascade;
alter table public.checks add constraint checks_property_id_fkey foreign key (property_id) references properties(id) on delete cascade;
alter table public.financials add constraint financials_property_id_fkey foreign key (property_id) references properties(id) on delete cascade;
alter table public.invitations add constraint invitations_organisation_id_fkey foreign key (organisation_id) references organisations(id) on delete cascade;
alter table public.invitations add constraint invitations_invited_by_fkey foreign key (invited_by) references auth.users(id) on delete set null;
alter table public.invitations add constraint invitations_claimed_by_fkey foreign key (claimed_by) references auth.users(id) on delete set null;
alter table public.data_entry_log add constraint data_entry_log_organisation_id_fkey foreign key (organisation_id) references organisations(id) on delete cascade;

create or replace function public.is_org_owner(org uuid) returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.organisation_members where organisation_id = org and user_id = auth.uid() and role = 'owner'); $$;
create or replace function public.is_org_member(org_id uuid) returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.organisation_members where organisation_id = org_id and user_id = auth.uid()); $$;
create or replace function public.can_access_company(comp uuid) returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.companies c where c.id = comp and (public.is_org_owner(c.organisation_id)
    or exists (select 1 from public.company_access a where a.company_id = c.id and a.user_id = auth.uid()))); $$;
create or replace function public.can_access_property(prop uuid) returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.properties p where p.id = prop and public.can_access_company(p.company_id)); $$;
create or replace function public.can_access_doc(object_name text) returns boolean language sql stable security definer set search_path to 'public', 'storage' as $$
  select case when (storage.foldername(object_name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then public.can_access_property(((storage.foldername(object_name))[1])::uuid) else false end $$;
create or replace function public.can_grant_access(comp uuid, uid uuid) returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.companies c where c.id = comp and public.is_org_owner(c.organisation_id)
    and exists (select 1 from public.organisation_members m where m.organisation_id = c.organisation_id and m.user_id = uid)); $$;
create or replace function public.can_manage_company_access(comp uuid) returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.companies c where c.id = comp and public.is_org_owner(c.organisation_id)); $$;
create or replace function public.claim_invitations() returns integer language plpgsql security definer set search_path to 'public' as $$
declare v_email text := lower(auth.jwt() ->> 'email'); inv record; n integer := 0;
begin
  if auth.uid() is null or v_email is null then return 0; end if;
  for inv in select * from public.invitations where lower(email) = v_email and claimed_at is null loop
    insert into public.organisation_members (organisation_id, user_id, role) values (inv.organisation_id, auth.uid(), 'member') on conflict (organisation_id, user_id) do nothing;
    insert into public.company_access (company_id, user_id) select c.id, auth.uid() from public.companies c where c.id = any(inv.company_ids) and c.organisation_id = inv.organisation_id on conflict do nothing;
    update public.invitations set claimed_at = now(), claimed_by = auth.uid() where id = inv.id;
    n := n + 1;
  end loop;
  return n;
end; $$;
create or replace function public.handle_new_user() returns trigger language plpgsql security definer set search_path to 'public' as $$
declare new_org_id uuid;
begin
  if exists (select 1 from public.invitations where lower(email) = lower(new.email) and claimed_at is null) then return new; end if;
  insert into public.organisations (name) values (coalesce(nullif(trim(new.raw_user_meta_data->>'organisation_name'), ''), 'My Portfolio')) returning id into new_org_id;
  insert into public.organisation_members (organisation_id, user_id, role) values (new_org_id, new.id, 'owner');
  return new;
exception when others then return new;
end; $$;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();

alter table public.checks enable row level security;
alter table public.companies enable row level security;
alter table public.company_access enable row level security;
alter table public.data_entry_log enable row level security;
alter table public.financials enable row level security;
alter table public.invitations enable row level security;
alter table public.organisation_members enable row level security;
alter table public.organisations enable row level security;
alter table public.properties enable row level security;
alter table public.tenancies enable row level security;
alter table public.tenants enable row level security;

create policy org_owner_write on public.organisations for update to authenticated using (is_org_owner(id)) with check (is_org_owner(id));
create policy org_select on public.organisations for select to authenticated using (is_org_member(id));
create policy members_owner_all on public.organisation_members for all to authenticated using (is_org_owner(organisation_id)) with check (is_org_owner(organisation_id));
create policy members_select_own on public.organisation_members for select to authenticated using (user_id = auth.uid());
create policy companies_delete on public.companies for delete to authenticated using (is_org_owner(organisation_id));
create policy companies_insert on public.companies for insert to authenticated with check (is_org_owner(organisation_id));
create policy companies_select on public.companies for select to authenticated using (is_org_owner(organisation_id) or can_access_company(id));
create policy companies_update on public.companies for update to authenticated using (is_org_owner(organisation_id)) with check (is_org_owner(organisation_id));
create policy financials_policy on public.financials for all to authenticated using (can_access_property(property_id)) with check (can_access_property(property_id));
create policy tenants_owner_only on public.tenants for all to authenticated using (is_org_owner(organisation_id)) with check (is_org_owner(organisation_id));
create policy tenancies_policy on public.tenancies for all to authenticated using (can_access_property(property_id)) with check (can_access_property(property_id));
create policy checks_policy on public.checks for all to authenticated using (can_access_property(property_id)) with check (can_access_property(property_id));
create policy properties_policy on public.properties for all to authenticated using (can_access_company(company_id)) with check (can_access_company(company_id));
create policy access_owner_delete on public.company_access for delete to authenticated using (can_manage_company_access(company_id));
create policy access_owner_insert on public.company_access for insert to authenticated with check (can_grant_access(company_id, user_id));
create policy access_owner_select on public.company_access for select to authenticated using (can_manage_company_access(company_id));
create policy access_select_own on public.company_access for select to authenticated using (user_id = auth.uid());
create policy invitations_owner_all on public.invitations for all to authenticated using (is_org_owner(organisation_id)) with check (is_org_owner(organisation_id));
create policy data_entry_log_owner_select on public.data_entry_log for select to authenticated using (is_org_owner(organisation_id));

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('property-documents', 'property-documents', false, 10485760, array['application/pdf','image/jpeg','image/png','image/webp','image/heic','image/heif']);
create policy property_docs_select on storage.objects for select to authenticated using (bucket_id = 'property-documents' and public.can_access_doc(name));
create policy property_docs_insert on storage.objects for insert to authenticated with check (bucket_id = 'property-documents' and public.can_access_doc(name));
create policy property_docs_delete on storage.objects for delete to authenticated using (bucket_id = 'property-documents' and public.can_access_doc(name));
