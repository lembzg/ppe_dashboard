import { useCallback, useEffect, useState } from 'react';
import { useDashboard } from '../components/DashboardContext.js';
import EditableTable from '../components/EditableTable.jsx';
import { NumericCell, Panel, Table } from '../components/ui.jsx';
import { formatDay } from '../lib/dates.js';
import { PERIOD_NAMES } from '../lib/format.js';
import { supabase } from '../lib/supabase.js';

const PERIODS = Object.keys(PERIOD_NAMES);
const REPORT_BUCKET = 'reports';
const FREQUENCIES = [
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
];
const FREQUENCY_LABELS = Object.fromEntries(FREQUENCIES.map((option) => [option.value, option.label]));

async function must(query) {
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return data;
}

async function loadReports() {
  const reports = await must(supabase
    .from('scheduled_reports')
    .select('id, site_id, name, frequency, recipients, report_runs(period_start, period_end, storage_path, incident_count, created_at)')
    .order('name'));
  return reports.map((report) => {
    const runs = report.report_runs.slice().sort((a, b) => (a.period_start < b.period_start ? 1 : -1));
    return { ...report, latest: runs[0] || null };
  });
}

async function runReportNow(reportId) {
  const { error } = await supabase.functions.invoke('reports/run-now', { body: { report_id: reportId } });
  if (error) {
    const detail = await error.context?.json?.().catch(() => null);
    throw new Error(detail?.error || error.message);
  }
}

async function downloadRun(run) {
  const fileName = run.storage_path.split('/').pop();
  const { data, error } = await supabase.storage.from(REPORT_BUCKET).createSignedUrl(run.storage_path, 60, { download: fileName });
  if (error) throw new Error(error.message);
  window.location.assign(data.signedUrl);
}

function periodLabel(run) {
  return run.period_start === run.period_end
    ? formatDay(run.period_start, { year: true })
    : formatDay(run.period_start, { weekday: false }) + ' to ' + formatDay(run.period_end, { weekday: false, year: true });
}

function ScoreCells({ scores }) {
  return PERIODS.map((period) => <NumericCell key={period} value={scores[period]} />);
}

function ScheduledReports() {
  const { data } = useDashboard();
  const isAdmin = data.currentUser.role === 'admin';
  const [reports, setReports] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [adding, setAdding] = useState(false);
  const [actionError, setActionError] = useState('');

  const refresh = useCallback(() => loadReports().then(setReports), []);
  useEffect(() => {
    refresh().catch(setLoadError);
  }, [refresh]);

  const siteOptions = data.sites.map((site) => ({ value: site.id, label: site.name }));
  const siteName = new Map(data.sites.map((site) => [site.id, site.name]));

  const action = isAdmin && (
    <button type="button" className="button panel-action" onClick={() => setAdding(true)}>Add report</button>
  );

  return (
    <Panel title="Scheduled reports" action={action}>
      {loadError && <p className="form-error" role="alert">Could not load reports: {loadError.message}</p>}
      {!reports && !loadError && <p className="panel-note">Loading…</p>}
      {reports && (
        <EditableTable
          adding={adding}
          setAdding={setAdding}
          columns={[
            { key: 'name', label: 'Report', input: { required: true, placeholder: 'Weekly safety summary' } },
            { key: 'site_id', label: 'Site', width: '120px', input: { type: 'select', required: true, options: siteOptions }, display: (row) => siteName.get(row.site_id) },
            { key: 'frequency', label: 'Frequency', width: '104px', input: { type: 'select', required: true, options: FREQUENCIES }, display: (row) => FREQUENCY_LABELS[row.frequency] },
            {
              key: 'recipients', label: 'Recipients', input: { placeholder: 'Optional, not emailed yet' },
              display: (row) => (row.recipients ? <span className="text-2">{row.recipients}</span> : <span className="text-3">None</span>),
            },
            {
              key: 'latest', label: 'Latest file', width: '168px',
              display: (row) => (row.latest ? (
                <a
                  className="link"
                  href="#"
                  title={row.latest.incident_count + ' incidents, generated ' + row.latest.created_at.slice(0, 16).replace('T', ' ') + ' UTC'}
                  onClick={(event) => {
                    event.preventDefault();
                    setActionError('');
                    downloadRun(row.latest).catch((error) => setActionError(error.message));
                  }}
                >
                  {periodLabel(row.latest)}
                </a>
              ) : <span className="text-3">Not generated yet</span>),
            },
          ]}
          rows={reports}
          newValues={{ name: '', site_id: data.currentSiteId, frequency: 'weekly', recipients: '' }}
          canEdit={() => isAdmin}
          actionsWidth={isAdmin ? '156px' : '0'}
          rowActions={isAdmin ? (row, { busy, run }) => (
            <button
              type="button"
              className="link link-button"
              disabled={busy}
              title="Generate the latest completed period now"
              onClick={() => run(async () => { await runReportNow(row.id); await refresh(); })}
            >
              Run now
            </button>
          ) : undefined}
          deleteWarning={(row) => 'Delete ' + row.name + '? Its generated files stay in storage but are no longer listed.'}
          onSave={async (values, row) => {
            const fields = {
              name: values.name.trim(),
              site_id: values.site_id,
              frequency: values.frequency,
              recipients: (values.recipients || '').trim(),
            };
            if (row) await must(supabase.from('scheduled_reports').update(fields).eq('id', row.id));
            else await must(supabase.from('scheduled_reports').insert({ ...fields, org_id: data.organisations[0].id }));
            await refresh();
          }}
          onDelete={isAdmin ? async (row) => {
            await must(supabase.from('scheduled_reports').delete().eq('id', row.id));
            await refresh();
          } : undefined}
        />
      )}
      {actionError && <p className="form-error" role="alert">{actionError}</p>}
      <p className="panel-note">
        Each report is a CSV of the site’s incidents for the last completed period in the site’s time zone (the previous day,
        Monday to Sunday, or calendar month), generated within the hour after the period ends. Recipients are stored but nothing is emailed yet: download the files here.
      </p>
    </Panel>
  );
}

function Benchmark() {
  const { data } = useDashboard();
  const [benchmark, setBenchmark] = useState(undefined);
  const [error, setError] = useState(null);
  const asOf = data.clock.live ? null : data.clock.date;

  useEffect(() => {
    let cancelled = false;
    supabase.rpc('benchmark', { p_as_of: asOf }).then(({ data: result, error: rpcError }) => {
      if (cancelled) return;
      if (rpcError) setError(rpcError);
      else setBenchmark(result);
    });
    return () => { cancelled = true; };
  }, [asOf]);

  if (error) return <div className="panel-note">Benchmark unavailable: {error.message}</div>;
  if (benchmark === undefined) return <div className="panel-note">Loading…</div>;
  if (!benchmark || benchmark.median == null) {
    return (
      <div className="panel-note">
        Available once at least {benchmark ? benchmark.min_sites : 5} sites contribute data
        {benchmark ? ' (' + benchmark.site_count + ' so far)' : ''}.
      </div>
    );
  }
  const rows = [
    { label: 'Your sites', value: benchmark.own },
    { label: 'Top quartile', value: benchmark.p75 },
    { label: 'Median', value: benchmark.median },
    { label: 'Bottom quartile', value: benchmark.p25 },
  ];
  return (
    <>
      <Table widths={[null, '88px']} columns={[{ label: 'Mean daily score' }, { label: 'Score', numeric: true }]}>
        {rows.map((row) => (
          <tr key={row.label} className={row.label === 'Your sites' ? 'is-current' : undefined}>
            <td>{row.label}</td>
            <NumericCell value={row.value ?? '−'} />
          </tr>
        ))}
      </Table>
      <p className="panel-note">
        Across {benchmark.site_count} sites on NODE that reported footage in the last {benchmark.days} days. Only these
        aggregates are shared between organisations.
      </p>
    </>
  );
}

export default function ReportsPage({ model }) {
  const { data } = useDashboard();
  const comparison = model.siteComparison;
  return (
    <div className="sheet">
      <div className="row row-2-1">
        <Panel title="Site comparison" meta="Safety score">
          <Table
            className="table-ranked"
            widths={['64px', null, '120px', '120px', '120px']}
            columns={[{ label: 'Rank' }, { label: 'Site' }, ...PERIODS.map((period) => ({ label: PERIOD_NAMES[period], numeric: true }))]}
            foot={(
              <>
                <tr><td /><td>Company average</td><ScoreCells scores={comparison.average} /></tr>
                <tr><td /><td>Median</td><ScoreCells scores={comparison.median} /></tr>
              </>
            )}
          >
            {comparison.rows.map((row, index) => {
              const isCurrent = row.id === data.currentSiteId;
              return (
                <tr key={row.id} className={isCurrent ? 'is-current' : undefined} aria-current={isCurrent ? 'true' : undefined}>
                  <td className="mono text-3">{index + 1}</td>
                  <td>{row.name}</td>
                  <ScoreCells scores={row.scores} />
                </tr>
              );
            })}
          </Table>
        </Panel>
        <Panel title="NODE benchmark">
          <Benchmark />
        </Panel>
      </div>
      <ScheduledReports />
    </div>
  );
}
