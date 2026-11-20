import { useCallback, useEffect, useRef, useState } from 'react';
import Dashboard from './Dashboard.jsx';
import { loadDashboardData } from './lib/loadData.js';
import { authLink, supabase } from './lib/supabase.js';

// ?asOf=YYYY-MM-DD shows the dashboard as of the end of that day.
const AS_OF = (() => {
  const value = new URLSearchParams(window.location.search).get('asOf');
  return /^\d{4}-\d{2}-\d{2}$/.test(value || '') ? value : null;
})();
// New incidents arrive over Realtime; this timer only moves the clock on and
// refreshes which cameras are online (heartbeats aren't pushed).
const CLOCK_REFRESH_MS = 60 * 1000;
// Incidents, their violations and clips arrive as separate inserts; wait for the
// burst to settle before reloading.
const REALTIME_DEBOUNCE_MS = 1500;
const SITE_STORAGE_KEY = 'ppe-dashboard-site';

function storedSiteId() {
  try {
    return window.localStorage.getItem(SITE_STORAGE_KEY);
  } catch {
    return null;
  }
}

function storeSiteId(siteId) {
  try {
    window.localStorage.setItem(SITE_STORAGE_KEY, siteId);
  } catch {
    // Private windows can refuse storage; the choice then lasts until reload.
  }
}

function SignIn() {
  const [note, setNote] = useState(authLink.error || '');
  const [busy, setBusy] = useState(false);

  async function onSubmit(event) {
    event.preventDefault();
    const form = new FormData(event.target);
    setBusy(true);
    const { error } = await supabase.auth.signInWithPassword({ email: form.get('email'), password: form.get('password') });
    setBusy(false);
    if (error) setNote(error.message);
  }

  return (
    <form className="sign-in" onSubmit={onSubmit}>
      <strong className="sign-in-title">NODE</strong>
      <input className="sign-in-input" name="email" type="email" placeholder="Email" required autoComplete="username" />
      <input className="sign-in-input" name="password" type="password" placeholder="Password" required autoComplete="current-password" />
      <button className="button" type="submit" disabled={busy}>Sign in</button>
      <span className="sign-in-note" role="alert">{note}</span>
    </form>
  );
}

// Shown after following an invite or password reset link, which signs the person in once.
function SetPassword({ onDone }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  async function onSubmit(event) {
    event.preventDefault();
    const form = new FormData(event.target);
    if (form.get('password') !== form.get('confirm')) {
      setNote('The passwords don\u2019t match.');
      return;
    }
    setBusy(true);
    const { error } = await supabase.auth.updateUser({ password: form.get('password') });
    setBusy(false);
    if (error) setNote(error.message);
    else onDone();
  }

  return (
    <form className="sign-in" onSubmit={onSubmit}>
      <strong className="sign-in-title">Choose a password</strong>
      <input className="sign-in-input" name="password" type="password" placeholder="New password" required minLength={8} autoComplete="new-password" />
      <input className="sign-in-input" name="confirm" type="password" placeholder="Repeat password" required minLength={8} autoComplete="new-password" />
      <button className="button" type="submit" disabled={busy}>Save password</button>
      <span className="sign-in-note" role="alert">{note}</span>
    </form>
  );
}

// Shows the sign-in form without a session, otherwise loads the user's data and shows the dashboard.
export default function App() {
  const [user, setUser] = useState(undefined); // undefined until the session is known
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [needsPassword, setNeedsPassword] = useState(authLink.type === 'invite' || authLink.type === 'recovery');
  const [siteId, setSiteId] = useState(storedSiteId);
  // 'live' while the Realtime channel is subscribed, 'connecting' otherwise, 'demo' with ?asOf=.
  const [connection, setConnection] = useState(AS_OF ? 'demo' : 'connecting');
  const siteIdRef = useRef(siteId);
  siteIdRef.current = siteId;

  useEffect(() => {
    // Only record the user here: awaiting other Supabase calls inside this callback can deadlock.
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setUser(session ? session.user : null);
    });
    return () => subscription.unsubscribe();
  }, []);

  const userId = user ? user.id : null;
  // Keeps the latest user for callbacks without re-running effects on token refreshes.
  const userRef = useRef(user);
  userRef.current = user;

  // Reloads in the background, for the site currently chosen.
  const reloadData = useCallback(
    () => loadDashboardData(userRef.current, AS_OF, siteIdRef.current).then(setData),
    [],
  );

  useEffect(() => {
    setData(null);
    setError(null);
    if (!userId) return undefined;
    let cancelled = false;
    loadDashboardData(userRef.current, AS_OF, siteIdRef.current)
      .then((loaded) => { if (!cancelled) setData(loaded); })
      .catch((loadError) => { if (!cancelled) setError(loadError); });
    if (AS_OF) return () => { cancelled = true; };

    const reload = () => {
      if (!cancelled) reloadData().catch(() => {});
    };
    const timer = setInterval(reload, CLOCK_REFRESH_MS);

    // Push: row-level security limits these changes to the user's organisation.
    let debounce = null;
    const onChange = () => {
      clearTimeout(debounce);
      debounce = setTimeout(reload, REALTIME_DEBOUNCE_MS);
    };
    const channel = supabase.channel('incidents-' + userId);
    ['incidents', 'violations', 'incident_clips'].forEach((table) => {
      channel.on('postgres_changes', { event: '*', schema: 'public', table }, onChange);
    });
    channel.subscribe((status) => {
      if (cancelled) return;
      if (status === 'SUBSCRIBED') {
        setConnection('live');
        // Catch up on anything missed while disconnected.
        reload();
      } else {
        setConnection('connecting');
      }
    });

    return () => {
      cancelled = true;
      clearInterval(timer);
      clearTimeout(debounce);
      supabase.removeChannel(channel);
    };
    // Reload only when the signed-in user changes, not on token refreshes.
  }, [userId, reloadData]);

  // Switching site keeps the current dashboard on screen until the new site has loaded.
  function chooseSite(nextSiteId) {
    storeSiteId(nextSiteId);
    siteIdRef.current = nextSiteId;
    setSiteId(nextSiteId);
    return reloadData();
  }

  if (user === undefined) return null;
  if (!user) return <SignIn />;
  if (needsPassword) return <SetPassword onDone={() => setNeedsPassword(false)} />;
  if (error) return <p className="app-message">Could not load data: {error.message}</p>;
  if (!data) return <p className="app-message">Loading…</p>;
  return <Dashboard data={data} reloadData={reloadData} chooseSite={chooseSite} connection={connection} />;
}
