import { useEffect, useState } from 'react';

interface PublicPage {
  name: string;
  description?: string | null;
  durationMinutes: number;
  hostName: string;
  companyName: string;
  timezone: string;
  accentColor?: string;
}
interface PublicBooking {
  token: string;
  status: string;
  start: string;
  end: string;
  pageName: string;
  hostName: string;
  canChange: boolean;
  slug?: string;
}

/** A call with no sign-in: plain fetch, the answers are those of `/api/public/*`. */
async function pub<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok)
    throw Object.assign(new Error(json.message ?? 'Erreur'), { status: res.status, code: json.error });
  return json as T;
}

const REASON: Record<string, string> = {
  'slot-taken': "Ce créneau vient d'être pris : choisissez-en un autre.",
  'too-late': 'Il est trop tard pour modifier ce rendez-vous : contactez directement votre interlocuteur.',
  'too-many': 'Vous avez déjà trois rendez-vous à venir sur cette page.',
};
const say = (e: unknown) =>
  e instanceof Error ? (REASON[(e as { code?: string }).code ?? ''] ?? e.message) : 'Erreur';
const fmt = (iso: string, tz?: string) =>
  new Date(iso).toLocaleString('fr-FR', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: tz,
  });

/** The public booking pages: `/rdv/<slug>` to choose a slot, `/rdv/b/<token>` to see, cancel or move it. */
export function PublicApp() {
  const parts = window.location.pathname.split('/').filter(Boolean); // rdv, slug | rdv, b, token[, action]
  return (
    <main className="ml-public" id="main">
      {parts[1] === 'b' ? <Mine token={parts[2]} action={parts[3]} /> : <Book slug={parts[1]} />}
    </main>
  );
}

function Book({ slug }: { slug: string }) {
  const [page, setPage] = useState<PublicPage | null>(null);
  const [slots, setSlots] = useState<Array<{ start: string; end: string }>>([]);
  const [missing, setMissing] = useState(false);
  const [pick, setPick] = useState<string | null>(null);
  const [form, setForm] = useState({ name: '', email: '', note: '', website: '' });
  const [done, setDone] = useState<PublicBooking | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    pub<PublicPage>('GET', `/public/booking-pages/${slug}`).then(
      (p) => {
        setPage(p);
        if (p.accentColor) document.documentElement.style.setProperty('--corail', p.accentColor);
      },
      () => setMissing(true),
    );
    const from = new Date().toISOString().slice(0, 10);
    pub<typeof slots>(
      'GET',
      `/public/booking-pages/${slug}/slots?from=${from}&to=${new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10)}`,
    ).then(setSlots, () => undefined);
  }, [slug]);
  if (missing) return <p className="ml-empty">Cette page de réservation n'existe pas ou est fermée.</p>;
  if (!page) return <p className="ml-empty">Chargement…</p>;
  if (done) {
    return (
      <section className="ml-card" aria-live="polite">
        <h1 className="ml-h1">Rendez-vous confirmé</h1>
        <p>
          {page.name} avec {page.hostName} : <strong>{fmt(done.start, page.timezone)}</strong> (
          {page.timezone}).
        </p>
        <p>Un mail de confirmation vous a été envoyé, avec les liens pour annuler ou déplacer.</p>
        <p>
          <a className="tk-btn" href={`/rdv/b/${done.token}`}>
            Voir mon rendez-vous
          </a>
        </p>
      </section>
    );
  }
  const byDay = new Map<string, typeof slots>();
  for (const s of slots) byDay.set(s.start.slice(0, 10), [...(byDay.get(s.start.slice(0, 10)) ?? []), s]);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      setDone(
        await pub<PublicBooking>('POST', `/public/booking-pages/${slug}/bookings`, {
          start: pick,
          name: form.name,
          email: form.email,
          note: form.note || undefined,
          website: form.website,
        }),
      );
    } catch (err) {
      setError(say(err));
    }
  };
  return (
    <section>
      <p className="ml-eyebrow">{page.companyName}</p>
      <h1 className="ml-h1">{page.name}</h1>
      <p className="ml-sub">
        Avec {page.hostName} · {page.durationMinutes} minutes · heure de {page.timezone}
      </p>
      {page.description && <p>{page.description}</p>}
      {slots.length === 0 && <p className="ml-empty">Aucun créneau disponible pour le moment.</p>}
      {[...byDay.entries()].map(([day, list]) => (
        <div key={day} className="ml-dayslots">
          <h2>
            {new Date(`${day}T12:00:00Z`).toLocaleDateString('fr-FR', {
              weekday: 'long',
              day: 'numeric',
              month: 'long',
            })}
          </h2>
          <div>
            {list.map((s) => (
              <button
                key={s.start}
                type="button"
                className={`tk-btn ${pick === s.start ? 'tk-btn--primary' : ''}`}
                aria-pressed={pick === s.start}
                onClick={() => setPick(s.start)}
              >
                {new Date(s.start).toLocaleTimeString('fr-FR', {
                  hour: '2-digit',
                  minute: '2-digit',
                  timeZone: page.timezone,
                })}
              </button>
            ))}
          </div>
        </div>
      ))}
      {pick && (
        <form className="ml-card" onSubmit={submit}>
          <h2>{fmt(pick, page.timezone)}</h2>
          <label className="ml-field">
            <span>Votre nom</span>
            <input
              className="tk-input"
              required
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </label>
          <label className="ml-field">
            <span>Votre adresse mail</span>
            <input
              className="tk-input"
              type="email"
              required
              value={form.email}
              onChange={(e) => setForm({ ...form, email: e.target.value })}
            />
          </label>
          <label className="ml-field">
            <span>Un mot pour préparer le rendez-vous (facultatif)</span>
            <textarea
              className="tk-input"
              rows={3}
              value={form.note}
              onChange={(e) => setForm({ ...form, note: e.target.value })}
            />
          </label>
          {/* A field only a bot fills in: out of sight and out of the tab order. */}
          <input
            className="ml-honey"
            tabIndex={-1}
            autoComplete="off"
            aria-hidden="true"
            name="website"
            value={form.website}
            onChange={(e) => setForm({ ...form, website: e.target.value })}
          />
          {error && (
            <p className="tk-error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="tk-btn tk-btn--primary">
            Confirmer le rendez-vous
          </button>
        </form>
      )}
    </section>
  );
}

function Mine({ token, action }: { token: string; action?: string }) {
  const [b, setB] = useState<PublicBooking | null>(null);
  const [slots, setSlots] = useState<Array<{ start: string }>>([]);
  const [error, setError] = useState('');
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    pub<PublicBooking>('GET', `/public/bookings/${token}`).then(
      (x) => {
        setB(x);
        if (x.slug)
          pub<typeof slots>('GET', `/public/booking-pages/${x.slug}/slots`).then(setSlots, () => undefined);
      },
      () => setMissing(true),
    );
  }, [token]);
  if (missing) return <p className="ml-empty">Ce rendez-vous est introuvable.</p>;
  if (!b) return <p className="ml-empty">Chargement…</p>;
  const cancel = () =>
    pub<PublicBooking>('POST', `/public/bookings/${token}/cancel`).then(setB, (e) => setError(say(e)));
  const move = (start: string) =>
    pub<PublicBooking>('POST', `/public/bookings/${token}/reschedule`, { start }).then(setB, (e) =>
      setError(say(e)),
    );
  return (
    <section className="ml-card">
      <h1 className="ml-h1">{b.pageName}</h1>
      <p>
        Avec {b.hostName} : <strong>{fmt(b.start)}</strong>
      </p>
      <p className="ml-sub">
        {b.status === 'cancelled' ? 'Ce rendez-vous est annulé.' : 'Ce rendez-vous est confirmé.'}
      </p>
      {error && (
        <p className="tk-error" role="alert">
          {error}
        </p>
      )}
      {b.status !== 'cancelled' && b.canChange && (
        <>
          <button type="button" className="tk-btn" onClick={cancel}>
            Annuler le rendez-vous
          </button>
          {(action === 'reschedule' || action === undefined) && slots.length > 0 && (
            <>
              <h2>Déplacer le rendez-vous</h2>
              <div className="ml-slotgrid">
                {slots.slice(0, 12).map((s) => (
                  <button
                    key={s.start}
                    type="button"
                    className="tk-btn tk-btn--small"
                    onClick={() => move(s.start)}
                  >
                    {fmt(s.start)}
                  </button>
                ))}
              </div>
            </>
          )}
        </>
      )}
      {b.status !== 'cancelled' && !b.canChange && (
        <p className="ml-note">Il est trop tard pour modifier ce rendez-vous en ligne.</p>
      )}
    </section>
  );
}
