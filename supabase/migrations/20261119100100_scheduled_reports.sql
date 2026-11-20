-- Scheduled reports: admins define them, the reports edge function generates a
-- CSV of the site's incidents for each completed period, and members download it.

create table scheduled_reports (
    id uuid primary key default gen_random_uuid(),
    org_id uuid not null references organisations (id) on delete cascade,
    site_id uuid not null references sites (id) on delete cascade,
    name text not null,
    frequency text not null check (frequency in ('daily', 'weekly', 'monthly')),
    -- Stored for when reports are emailed; nothing sends to them yet.
    recipients text not null default '',
    created_at timestamptz not null default now()
);

-- One generated file per report and period. Written only by the reports function.
create table report_runs (
    id uuid primary key default gen_random_uuid(),
    report_id uuid not null references scheduled_reports (id) on delete cascade,
    period_start date not null,
    period_end date not null,
    storage_path text not null unique,
    incident_count int not null,
    created_at timestamptz not null default now(),
    unique (report_id, period_start)
);

alter table scheduled_reports enable row level security;
alter table report_runs enable row level security;

create policy "members read scheduled reports" on scheduled_reports for select to authenticated
    using (org_id = private.current_org_id());
create policy "admins manage scheduled reports" on scheduled_reports for all to authenticated
    using (private.is_admin() and org_id = private.current_org_id())
    with check (private.is_admin() and org_id = private.current_org_id() and private.site_in_org(site_id));

create policy "members read report runs" on report_runs for select to authenticated
    using (exists (select 1 from scheduled_reports r where r.id = report_id and r.org_id = private.current_org_id()));

insert into storage.buckets (id, name, public) values ('reports', 'reports', false);

create policy "members read report files" on storage.objects for select to authenticated
    using (
        bucket_id = 'reports'
        and exists (
            select 1 from public.report_runs run
            join public.scheduled_reports r on r.id = run.report_id
            -- objects.name, not name: scheduled_reports has its own name column.
            where run.storage_path = objects.name and r.org_id = private.current_org_id()
        )
    );

-- Hourly, ask the reports function to generate any report whose period has ended.
-- Needs two Vault secrets (see README): project_url and reports_cron_secret. Until
-- they exist the job does nothing.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

select cron.schedule(
    'generate-scheduled-reports',
    '15 * * * *',
    $$
    select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/reports/run',
        headers := jsonb_build_object(
            'content-type', 'application/json',
            'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'reports_cron_secret')
        ),
        body := '{}'::jsonb
    )
    where exists (select 1 from vault.decrypted_secrets where name = 'project_url')
      and exists (select 1 from vault.decrypted_secrets where name = 'reports_cron_secret')
    $$
);
