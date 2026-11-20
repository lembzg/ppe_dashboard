import { formatDay } from '../lib/dates.js';
import { PERIOD_NAMES } from '../lib/format.js';
import Scope from './Scope.jsx';

const CONNECTION_LABELS = { live: 'Live', connecting: 'Connecting' };

export default function Topbar({ data, scope, connection, onExport, live, period, setPeriod, showPeriod, openMenu, setOpenMenu }) {
  return (
    <header className="topbar">
      <Scope data={data} scope={scope} openMenu={openMenu} setOpenMenu={setOpenMenu} />
      <div className="topbar-spacer" />
      <span className="topbar-date">{formatDay(data.clock.date, { year: true })}</span>
      <div className="segmented" role="group" aria-label="Period" hidden={!showPeriod}>
        {Object.keys(PERIOD_NAMES).map((key) => (
          <button key={key} type="button" aria-pressed={key === period} onClick={() => setPeriod(key)}>
            {PERIOD_NAMES[key]}
          </button>
        ))}
      </div>
      <div className="live">
        {data.clock.live ? (
          // Live once the Realtime subscription is up: new incidents then appear without a reload.
          <span className={'live-state' + (connection === 'live' ? '' : ' is-connecting')} title={connection === 'live' ? 'New incidents appear as they are reported' : 'Reconnecting; figures may be out of date'}>
            <span className="live-dot" aria-hidden="true" />{CONNECTION_LABELS[connection] || 'Live'}
          </span>
        ) : (
          // ?asOf= demo mode: say so, and link back to the live dashboard on the same page.
          <span className="live-state">Demo<a className="live-exit" href={window.location.pathname + window.location.hash}>Go live</a></span>
        )}
        <span className="live-meta num">{live.camerasOnline} of {live.cameraCount} cameras online</span>
        <span className="live-meta num">Last event {live.lastEventTime || 'None'}</span>
      </div>
      <button type="button" className="button" onClick={onExport || undefined} disabled={!onExport} title={onExport ? 'Download the incidents shown as CSV' : 'Nothing to export on this page'}>Export</button>
    </header>
  );
}
