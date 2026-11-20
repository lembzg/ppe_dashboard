/*
 * Scheduled reports. Each report covers one site and a frequency; for every
 * completed period (yesterday, last Monday to Sunday, last calendar month in the
 * site's timezone) this writes a CSV of the site's incidents to the private
 * `reports` bucket and records a report_runs row.
 *
 *   POST /reports/run      generate every report whose latest period has no file yet.
 *                          Called hourly by pg_cron with x-cron-secret.
 *   POST /reports/run-now  { report_id }  regenerate one report's latest period.
 *                          Called by an admin from the Reports page with their session.
 *
 * Nothing is emailed: recipients are stored for later, and members download the
 * files from the Reports page.
 */
import { createClient } from 'npm:@supabase/supabase-js@2.118.0';

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
});

const REPORT_BUCKET = 'reports';
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, x-client-info, apikey, content-type',
  'access-control-allow-methods': 'POST, OPTIONS',
};

type Report = {
  id: string;
  org_id: string;
  site_id: string;
  name: string;
  frequency: 'daily' | 'weekly' | 'monthly';
  sites: { name: string; timezone: string };
};

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS_HEADERS, 'content-type': 'application/json' } });
}

async function must<T>(query: PromiseLike<{ data: T; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return data;
}

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

/* Dates: 'YYYY-MM-DD' keys handled in UTC, as in the frontend. */

function addDays(dateKey: string, days: number) {
  const date = new Date(dateKey + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function localParts(instant: Date, timeZone: string) {
  const parts: Record<string, string> = {};
  new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant).forEach((part) => { parts[part.type] = part.value; });
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}` };
}

// The most recent period of this frequency that has fully ended, as of `today` (local).
function latestPeriod(frequency: Report['frequency'], today: string) {
  if (frequency === 'daily') {
    const day = addDays(today, -1);
    return { start: day, end: day };
  }
  if (frequency === 'weekly') {
    const weekday = (new Date(today + 'T00:00:00Z').getUTCDay() + 6) % 7; // Monday = 0
    const thisMonday = addDays(today, -weekday);
    return { start: addDays(thisMonday, -7), end: addDays(thisMonday, -1) };
  }
  const firstOfThisMonth = today.slice(0, 8) + '01';
  const end = addDays(firstOfThisMonth, -1);
  return { start: end.slice(0, 8) + '01', end };
}

/* CSV */

function csvCell(value: unknown) {
  const text = value == null ? '' : String(value);
  return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function toCsv(rows: unknown[][]) {
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

async function generate(report: Report, period: { start: string; end: string }) {
  const timeZone = report.sites.timezone;
  // Fetch a day either side in UTC, then keep incidents whose local date is in the period.
  const rows = await must(admin
    .from('incidents')
    .select('id, started_at, ended_at, zones!inner(name, site_id), devices(serial), shifts(name), violations(violation_types(label, code, severity_points)), incident_clips(storage_path)')
    .eq('zones.site_id', report.site_id)
    .gte('started_at', addDays(period.start, -1) + 'T00:00:00Z')
    .lt('started_at', addDays(period.end, 2) + 'T00:00:00Z')
    .order('started_at'));

  // deno-lint-ignore no-explicit-any
  const incidents = (rows as any[])
    .map((row) => ({ row, local: localParts(new Date(row.started_at), timeZone) }))
    .filter(({ row, local }) => row.violations.length && local.date >= period.start && local.date <= period.end);

  const lines: unknown[][] = [['date', 'time', 'incident_id', 'violations', 'codes', 'points', 'zone', 'camera', 'shift', 'duration_s', 'clip']];
  for (const { row, local } of incidents) {
    // deno-lint-ignore no-explicit-any
    const types = row.violations.map((v: any) => v.violation_types).sort((a: any, b: any) => b.severity_points - a.severity_points);
    const durationS = row.ended_at ? Math.round((new Date(row.ended_at).getTime() - new Date(row.started_at).getTime()) / 1000) : '';
    lines.push([
      local.date,
      local.time,
      row.id,
      // deno-lint-ignore no-explicit-any
      types.map((t: any) => t.label).join('; '),
      // deno-lint-ignore no-explicit-any
      types.map((t: any) => t.code).join('; '),
      // deno-lint-ignore no-explicit-any
      types.reduce((total: number, t: any) => total + t.severity_points, 0),
      row.zones.name,
      row.devices?.serial ?? '',
      row.shifts?.name ?? '',
      durationS,
      row.incident_clips.length ? 'yes' : 'no',
    ]);
  }

  const path = `${report.org_id}/${report.id}/${period.start}_${period.end}.csv`;
  const { error } = await admin.storage.from(REPORT_BUCKET).upload(path, new Blob([toCsv(lines)], { type: 'text/csv' }), {
    contentType: 'text/csv',
    upsert: true,
  });
  if (error) throw new Error(error.message);

  await must(admin.from('report_runs').upsert({
    report_id: report.id,
    period_start: period.start,
    period_end: period.end,
    storage_path: path,
    incident_count: incidents.length,
    created_at: new Date().toISOString(),
  }, { onConflict: 'report_id,period_start' }));

  return { report_id: report.id, period_start: period.start, period_end: period.end, incident_count: incidents.length };
}

const REPORT_COLUMNS = 'id, org_id, site_id, name, frequency, sites(name, timezone)';

async function runDue() {
  const reports = (await must(admin.from('scheduled_reports').select(REPORT_COLUMNS))) as unknown as Report[];
  const generated = [];
  const failed = [];
  for (const report of reports) {
    const period = latestPeriod(report.frequency, localParts(new Date(), report.sites.timezone).date);
    const existing = await must(admin.from('report_runs').select('id').eq('report_id', report.id).eq('period_start', period.start).maybeSingle());
    if (existing) continue;
    try {
      generated.push(await generate(report, period));
    } catch (error) {
      console.error(`Report ${report.id} failed`, error);
      failed.push({ report_id: report.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { generated, failed };
}

async function runNow(request: Request, body: { report_id?: string }) {
  const token = request.headers.get('authorization')?.replace(/^Bearer /i, '');
  if (!token) throw new HttpError(401, 'Not signed in');
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user) throw new HttpError(401, 'Not signed in');
  const profile = await must(admin.from('profiles').select('org_id, role').eq('id', data.user.id).maybeSingle());
  if (!profile || profile.role !== 'admin') throw new HttpError(403, 'Only admins can run reports');

  const report = (await must(admin.from('scheduled_reports').select(REPORT_COLUMNS).eq('id', body.report_id ?? '').maybeSingle())) as unknown as Report | null;
  if (!report || report.org_id !== profile.org_id) throw new HttpError(404, 'Report not found');
  return generate(report, latestPeriod(report.frequency, localParts(new Date(), report.sites.timezone).date));
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
  try {
    if (request.method !== 'POST') throw new HttpError(405, 'Use POST');
    const route = new URL(request.url).pathname.replace(/^.*\/reports/, '');
    const body = await request.json().catch(() => ({}));

    if (route === '/run') {
      const secret = Deno.env.get('REPORTS_CRON_SECRET');
      const given = request.headers.get('x-cron-secret') ?? '';
      if (!secret || !timingSafeEqual(given, secret)) throw new HttpError(401, 'Wrong or missing cron secret');
      return json(await runDue());
    }
    if (route === '/run-now') return json(await runNow(request, body));
    throw new HttpError(404, 'Unknown route');
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) console.error(error);
    return json({ error: error instanceof Error ? error.message : String(error) }, status);
  }
});
