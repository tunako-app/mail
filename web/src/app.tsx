import { AppMark, type CreateAction, TunakoBar, useIsAdmin } from '@tunako/react';
import {
  BrowserRouter,
  Link,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from 'react-router';
import { useMail } from './lib';
import { Admin } from './pages/admin';
import { Agenda, EventPage } from './pages/agenda';
import { Bookings } from './pages/bookings';
import { Compose } from './pages/compose';
import { Contacts } from './pages/contacts';
import { Courrier } from './pages/courrier';
import { Settings } from './pages/settings';

const TABS = [
  {
    to: '/',
    label: 'Courrier',
    match: (p: string) =>
      p === '/' || p.startsWith('/mailbox') || p.startsWith('/threads') || p.startsWith('/compose'),
  },
  {
    to: '/agenda',
    label: 'Agenda',
    match: (p: string) => p.startsWith('/agenda') || p.startsWith('/events'),
  },
  { to: '/contacts', label: 'Contacts', match: (p: string) => p.startsWith('/contacts') },
  { to: '/bookings', label: 'Réservations', match: (p: string) => p.startsWith('/bookings') },
  { to: '/admin', label: 'Administration', match: (p: string) => p.startsWith('/admin'), admin: true },
];

function Header({ admin }: { admin: boolean }) {
  const { pathname } = useLocation();
  const nav = useNavigate();
  const onAgenda = pathname.startsWith('/agenda');
  return (
    <div className="ml-appbar">
      <Link to="/" className="ml-appbar__name">
        <AppMark app="mail" size={28} />
        Mail
      </Link>
      <nav aria-label="Mail">
        {TABS.filter((t) => !t.admin || admin).map((t) => (
          <Link key={t.to} to={t.to} aria-current={t.match(pathname) ? 'page' : undefined}>
            {t.label}
          </Link>
        ))}
        <Link to="/settings" aria-current={pathname.startsWith('/settings') ? 'page' : undefined}>
          Réglages
        </Link>
      </nav>
      <button
        type="button"
        className="tk-btn tk-btn--primary ml-appbar__write"
        onClick={() => nav(onAgenda ? '/agenda?new=1' : '/compose')}
      >
        {onAgenda ? '+ Nouvel événement' : '+ Écrire'}
      </button>
    </div>
  );
}

/** `/r/<urn>` is where the cards of this app point: forward to the page of the object. */
function Reference() {
  const { '*': rest } = useParams();
  const urn = rest ?? '';
  const type = urn.split(':')[4];
  const id = urn.split(':').slice(5).join(':');
  if (type === 'mailthread') return <Navigate to={`/threads/${id}`} replace />;
  if (type === 'event') return <Navigate to={`/events/${id}`} replace />;
  if (type === 'mailbox') return <Navigate to={`/mailbox/${id}`} replace />;
  if (type === 'calendar') return <Navigate to="/agenda" replace />;
  if (type === 'addressbook') return <Navigate to="/contacts" replace />;
  return <Navigate to="/" replace />;
}

// Where Home and ID really serve what the bar links to (their routes, not the kit's defaults).
const PATHS = { profile: '/account/profile' };

function Bar() {
  const nav = useNavigate();
  const create: CreateAction[] = [
    { app: 'mail', label: 'Message', onSelect: () => nav('/compose') },
    { app: 'mail', label: 'Événement', onSelect: () => nav('/agenda?new=1') },
  ];
  return <TunakoBar create={create} paths={PATHS} />;
}

export function App() {
  const mail = useMail();
  const admin = useIsAdmin(async () => {
    try {
      await mail.send('GET', '/api/admin/settings');
      return true;
    } catch {
      return false;
    }
  });
  return (
    <BrowserRouter>
      <div className="tk-page ml-shell">
        <Bar />
        <Header admin={admin} />
        <main className="ml-main" id="main">
          <Routes>
            <Route path="/" element={<Courrier />} />
            <Route path="/mailbox/:mailboxId" element={<Courrier />} />
            <Route path="/threads/:threadId" element={<Courrier />} />
            <Route path="/compose" element={<Compose />} />
            <Route path="/agenda" element={<Agenda />} />
            <Route path="/events/:eventId" element={<EventPage />} />
            <Route path="/contacts" element={<Contacts />} />
            <Route path="/bookings" element={<Bookings />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="/admin" element={<Admin />} />
            <Route path="/admin/:section" element={<Admin />} />
            <Route path="/r/*" element={<Reference />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </main>
      </div>
    </BrowserRouter>
  );
}
