-- Test stand-in for the production database STRUCTURE as of 8 Dec 2026 (no data).
-- Function bodies and policies below are copied from production so the access tests are realistic.
-- Supabase's auth and storage schemas are replaced by minimal stubs.

create role anon nologin;
create role authenticated nologin;

create schema auth;
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema auth to authenticated, anon;

create schema storage;
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text not null, name text not null);
create function storage.foldername(name text) returns text[] language sql immutable as
  $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'),1)-1] $$;
grant usage on schema storage to authenticated, anon;
grant select, insert, delete on storage.objects to authenticated;
alter table storage.objects enable row level security;

create table public.organisations (id uuid primary key default gen_random_uuid(), name text, created_at timestamptz default now());
create table public.organisation_members (id uuid primary key default gen_random_uuid(), organisation_id uuid references public.organisations(id), user_id uuid, role text, created_at timestamptz default now(), unique(organisation_id,user_id));
create table public.companies (id uuid primary key default gen_random_uuid(), organisation_id uuid references public.organisations(id), name text not null, created_at timestamptz default now());
create table public.company_access (company_id uuid references public.companies(id) on delete cascade, user_id uuid, primary key(company_id,user_id));
create table public.properties (id uuid primary key default gen_random_uuid(), company_id uuid references public.companies(id), address text not null, type text not null default 'BTL', tenants integer, purchase_date date, notes text, created_at timestamptz default now(), lockbox_code text);
create table public.tenants (id uuid primary key default gen_random_uuid(), organisation_id uuid, first_name text not null, last_name text not null);
create table public.tenancies (
  id uuid primary key default gen_random_uuid(),
  property_id uuid references public.properties(id) on delete cascade,
  tenant_id uuid references public.tenants(id) on delete set null,
  start_date date, end_date date, rent_amount numeric, rent_frequency text,
  deposit_amount numeric, deposit_scheme text, deposit_ref text, deposit_date date,
  break_clause date, notes text, doc_link text, created_at timestamptz default now(),
  tenant_name text, tenant_email text, tenant_phone text);
create table public.checks (id uuid primary key default gen_random_uuid(), property_id uuid references public.properties(id) on delete cascade, type text not null, due date, doc_link text, notes text, created_at timestamptz default now(), doc_path text, doc_name text);

-- production function bodies
create function public.is_org_owner(org uuid) returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.organisation_members where organisation_id = org and user_id = auth.uid() and role = 'owner');
$$;
create function public.can_access_company(comp uuid) returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.companies c where c.id = comp and (public.is_org_owner(c.organisation_id)
    or exists (select 1 from public.company_access a where a.company_id = c.id and a.user_id = auth.uid())));
$$;
create function public.can_access_property(prop uuid) returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.properties p where p.id = prop and public.can_access_company(p.company_id));
$$;
create function public.can_access_doc(object_name text) returns boolean language sql stable security definer set search_path to 'public', 'storage' as $$
  select case when (storage.foldername(object_name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then public.can_access_property(((storage.foldername(object_name))[1])::uuid) else false end
$$;

-- production policies
alter table public.companies enable row level security;
alter table public.properties enable row level security;
alter table public.tenancies enable row level security;
alter table public.checks enable row level security;
create policy companies_select on public.companies for select to authenticated using (is_org_owner(organisation_id) or can_access_company(id));
create policy properties_policy on public.properties for all to authenticated using (can_access_company(company_id)) with check (can_access_company(company_id));
create policy tenancies_policy on public.tenancies for all to authenticated using (can_access_property(property_id)) with check (can_access_property(property_id));
create policy checks_policy on public.checks for all to authenticated using (can_access_property(property_id)) with check (can_access_property(property_id));
create policy property_docs_select on storage.objects for select to authenticated using (bucket_id = 'property-documents' and can_access_doc(name));
create policy property_docs_insert on storage.objects for insert to authenticated with check (bucket_id = 'property-documents' and can_access_doc(name));
create policy property_docs_delete on storage.objects for delete to authenticated using (bucket_id = 'property-documents' and can_access_doc(name));

grant usage on schema public to authenticated, anon;
grant select, insert, update, delete on all tables in schema public to authenticated, anon;
