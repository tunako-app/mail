import { useState } from 'react';
import { Empty, ErrorLine, longDate, useAct, useGet } from '../lib';

interface Page {
  id: string;
  name: string;
  slug: string;
  durationMinutes: number;
  published: boolean;
  publicUrl: string;
  bookingsThisMonth?: number;
  windows: Array<{ day: string; start: string; end: string }>;
}
interface Booking {
  id: string;
  start: string;
  guestName: string;
  guestEmail: string;
  note?: string | null;
  status: string;
}

const WEEK = [
  ['mon', 'Lun'],
  ['tue', 'Mar'],
  ['wed', 'Mer'],
  ['thu', 'Jeu'],
  ['fri', 'Ven'],
] as const;

export function Bookings() {
  const pages = useGet<Page[]>('/api/booking-pages');
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const page = pages.data?.find((p) => p.id === open);
  return (
    <div className="ml-with-side">
      <section>
        <header className="ml-head">
          <div>
            <h1 className="ml-h1">Pages de réservation</h1>
            <p className="ml-sub">
              Vos clients choisissent un créneau : l'événement arrive dans votre agenda.
            </p>
          </div>
          <button type="button" className="tk-btn tk-btn--primary" onClick={() => setCreating(true)}>
            + Nouvelle page
          </button>
        </header>
        {creating && <NewPage onDone={() => setCreating(false)} />}
        <ul className="ml-cards">
          {pages.data?.map((p) => (
            <li key={p.id} className="ml-card">
              <h2>{p.name}</h2>
              <p className="ml-sub">
                {p.durationMinutes} min · {p.bookingsThisMonth ?? 0} rendez-vous ce mois ·{' '}
                {p.published ? 'Publiée' : 'Non publiée'}
              </p>
              <p>
                <code>{p.publicUrl}</code>
              </p>
              <div className="ml-actions">
                <button
                  type="button"
                  className="tk-btn"
                  onClick={() => navigator.clipboard?.writeText(p.publicUrl)}
                >
                  Copier le lien
                </button>
                <Toggle page={p} />
                <button type="button" className="tk-btn" onClick={() => setOpen(p.id)}>
                  Rendez-vous pris
                </button>
              </div>
            </li>
          ))}
          {pages.data?.length === 0 && (
            <li>
              <Empty>Aucune page. Créez-en une pour recevoir des rendez-vous.</Empty>
            </li>
          )}
        </ul>
      </section>
      {page && <List page={page} onClose={() => setOpen(null)} />}
    </div>
  );
}

function Toggle({ page }: { page: Page }) {
  const set = useAct<unknown, void>('PATCH', `/api/booking-pages/${page.id}`, () => ({
    published: !page.published,
  }));
  return (
    <button type="button" className="tk-btn" onClick={() => set.mutate()}>
      {page.published ? 'Fermer la page' : 'Publier'}
    </button>
  );
}

function List({ page, onClose }: { page: Page; onClose: () => void }) {
  const list = useGet<{ items: Booking[] }>(`/api/booking-pages/${page.id}/bookings`);
  return (
    <aside className="ml-panel" aria-label={`Rendez-vous de ${page.name}`}>
      <button
        type="button"
        className="tk-btn tk-btn--ghost ml-panel__close"
        aria-label="Fermer"
        onClick={onClose}
      >
        ×
      </button>
      <h2>{page.name}</h2>
      <ul className="ml-attendees">
        {list.data?.items.map((b) => (
          <li key={b.id}>
            <strong>{b.guestName}</strong>{' '}
            <span className="ml-sub">
              {b.guestEmail} · {longDate(b.start)} ·{' '}
              {b.status === 'cancelled' ? 'annulé' : b.status === 'moved' ? 'déplacé' : 'confirmé'}
            </span>
            {b.note && (
              <>
                <br />
                <span className="ml-sub">{b.note}</span>
              </>
            )}
          </li>
        ))}
        {list.data?.items.length === 0 && <li className="ml-sub">Aucun rendez-vous.</li>}
      </ul>
    </aside>
  );
}

function NewPage({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState('Premier rendez-vous');
  const [duration, setDuration] = useState(30);
  const [days, setDays] = useState<string[]>(['mon', 'tue', 'wed', 'thu', 'fri']);
  const [start, setStart] = useState('09:00');
  const [end, setEnd] = useState('17:00');
  const [crm, setCrm] = useState(false);
  const create = useAct<unknown, void>('POST', '/api/booking-pages', () => ({
    name,
    durationMinutes: duration,
    windows: days.map((day) => ({ day, start, end })),
    createCrmContact: crm,
    published: true,
  }));
  return (
    <form
      className="ml-card"
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate(undefined, { onSuccess: onDone });
      }}
    >
      <h2>Nouvelle page de réservation</h2>
      <label className="ml-field">
        <span>Type de rendez-vous</span>
        <input className="tk-input" required value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="ml-field">
        <span>Durée</span>
        <select className="tk-input" value={duration} onChange={(e) => setDuration(Number(e.target.value))}>
          {[15, 30, 45, 60, 90].map((d) => (
            <option key={d} value={d}>
              {d} minutes
            </option>
          ))}
        </select>
      </label>
      <fieldset className="ml-field">
        <legend>Jours</legend>
        {WEEK.map(([d, label]) => (
          <label key={d} className="ml-check">
            <input
              type="checkbox"
              checked={days.includes(d)}
              onChange={() => setDays(days.includes(d) ? days.filter((x) => x !== d) : [...days, d])}
            />{' '}
            {label}
          </label>
        ))}
      </fieldset>
      <div className="ml-row">
        <label className="ml-field">
          <span>De</span>
          <input className="tk-input" type="time" value={start} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label className="ml-field">
          <span>À</span>
          <input className="tk-input" type="time" value={end} onChange={(e) => setEnd(e.target.value)} />
        </label>
      </div>
      <label className="ml-check">
        <input type="checkbox" checked={crm} onChange={(e) => setCrm(e.target.checked)} /> Créer le contact
        dans le CRM à la réservation
      </label>
      <ErrorLine error={create.error} />
      <div className="ml-actions">
        <button type="submit" className="tk-btn tk-btn--primary">
          Créer la page
        </button>
        <button type="button" className="tk-btn" onClick={onDone}>
          Annuler
        </button>
      </div>
    </form>
  );
}
