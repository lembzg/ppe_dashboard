-- score_configs.baseline_score is the severity points a site can absorb in a
-- window before its score reaches 0 (frontend/src/lib/score.js). No rows existed
-- before, so give score_window a default and require a positive baseline; admins
-- set one per site on the Configuration page.
alter table score_configs alter column score_window set default 'daily';
alter table score_configs add constraint score_configs_baseline_positive check (baseline_score > 0);

-- Cross-organisation benchmark for the Reports page. Every site that reported a
-- session in the window contributes its mean daily score, computed as in
-- frontend/src/lib/score.js: round(100 * max(0, baseline - points) / baseline). Only aggregates leave the function, and none
-- at all until MIN_SITES sites contribute, so no other organisation's site can be
-- picked out.
create function public.benchmark(p_as_of date default null, p_days int default 30) returns json
language sql stable security definer set search_path = '' as $$
    with site_windows as (
        select s.id as site_id, s.org_id, s.timezone,
               coalesce(c.baseline_score, 100) as baseline,
               coalesce(p_as_of, (now() at time zone s.timezone)::date) as last_day
        from public.sites s
        left join public.score_configs c on c.site_id = s.id
    ),
    contributing as (
        select w.* from site_windows w
        where exists (
            select 1 from public.device_sessions ds
            join public.devices d on d.id = ds.device_id
            join public.zones z on z.id = d.zone_id
            where z.site_id = w.site_id
              and (ds.started_at at time zone w.timezone)::date between w.last_day - (p_days - 1) and w.last_day
        )
    ),
    day_points as (
        select c.site_id, (i.started_at at time zone c.timezone)::date as day, sum(vt.severity_points) as points
        from contributing c
        join public.zones z on z.site_id = c.site_id
        join public.incidents i on i.zone_id = z.id
        join public.violations v on v.incident_id = i.id
        join public.violation_types vt on vt.id = v.violation_type_id
        where (i.started_at at time zone c.timezone)::date between c.last_day - (p_days - 1) and c.last_day
        group by 1, 2
    ),
    site_scores as (
        select c.site_id, c.org_id,
               avg(round(100.0 * greatest(0, c.baseline - coalesce(p.points, 0)) / c.baseline)) as score
        from contributing c
        cross join lateral generate_series(c.last_day - (p_days - 1), c.last_day, interval '1 day') as g(day)
        left join day_points p on p.site_id = c.site_id and p.day = g.day::date
        group by 1, 2
    ),
    summary as (
        select count(*) as site_count,
               percentile_cont(0.25) within group (order by score) as p25,
               percentile_cont(0.5) within group (order by score) as median,
               percentile_cont(0.75) within group (order by score) as p75,
               avg(score) filter (where org_id = private.current_org_id()) as own
        from site_scores
    )
    select case when private.current_org_id() is null then null else json_build_object(
        'days', p_days,
        'min_sites', 5,
        'site_count', site_count,
        'p25', case when site_count >= 5 then round(p25::numeric) end,
        'median', case when site_count >= 5 then round(median::numeric) end,
        'p75', case when site_count >= 5 then round(p75::numeric) end,
        'own', round(own::numeric)
    ) end
    from summary
$$;

revoke all on function public.benchmark(date, int) from public, anon;
grant execute on function public.benchmark(date, int) to authenticated;
