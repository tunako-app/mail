import { useApps } from '@tunako/react';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import {
  type Address,
  type CalEvent,
  type Calendar,
  Empty,
  ErrorLine,
  type Suggestion,
  useAct,
  useGet,
  useMail,
} from '../lib';

const DAYS = [
  ['lun', 'L'],
  ['mar', 'M'],
  ['mer', 'M'],
  ['jeu', 'J'],
  ['ven', 'V'],
  ['sam', 'S'],
  ['dim', 'D'],
] as const;
const COLORS = ['#e0633e', '#2b8aa8', '#6b7280', '#2f7d6d', '#7c3aed', '#a16207'];
const HOUR = 52; // px per hour in the grid
const KIND_COLOR: Record<string, string> = {
  personal: '#e0633e',
  tasks: '#2f7d6d',
  absences: '#6b7280',
  team: '#2b8aa8',
  company: '#7c3aed',
};
const calendarColor = (c: Calendar | undefined, i: number) =>
  c?.color ?? KIND_COLOR[c?.kind ?? ''] ?? COLORS[i % COLORS.length];

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const mondayOf = (d: Date) => addDays(startOfDay(d), -((d.getDay() + 6) % 7));
const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const hm = (d: Date) => d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const local = (iso: string) => {
  const d = new Date(iso);
  return `${ymd(d)}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

type View = 'day' | 'week' | 'month';

export function EventPage() {
  return <Agenda />;
}

export function Agenda() {
  const { eventId } = useParams();
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const [view, setView] = useState<View>('week');
  // On a Saturday or a Sunday the week to look at is the next one.
  const [anchor, setAnchor] = useState(() => {
    const t = startOfDay(new Date());
    return t.getDay() === 6 || t.getDay() === 0 ? mondayOf(addDays(t, 2)) : t;
  });
  const [weekend, setWeekend] = useState(false);
  const [hidden, setHidden] = useState<string[]>([]);
  const [creating, setCreating] = useState(params.get('new') === '1');
  const calendars = useGet<Calendar[]>('/api/calendars');

  const range = useMemo(() => {
    if (view === 'day') return { from: anchor, to: addDays(anchor, 1) };
    if (view === 'week') return { from: mondayOf(anchor), to: addDays(mondayOf(anchor), 7) };
    const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
    return { from: mondayOf(first), to: addDays(mondayOf(first), 42) };
  }, [view, anchor]);
  const events = useGet<CalEvent[]>(
    `/api/events?from=${range.from.toISOString()}&to=${range.to.toISOString()}`,
    { refetchMs: 60_000 },
  );
  const colorOf = (calendarId: string) =>
    calendarColor(
      calendars.data?.find((c) => c.id === calendarId),
      calendars.data?.findIndex((c) => c.id === calendarId) ?? 0,
    );
  const visible = (events.data ?? []).filter(
    (e) => !hidden.includes(e.calendarId) || e.myResponse === 'needs-action',
  );
  const pending = (events.data ?? []).find(
    (e) => e.myResponse === 'needs-action' && new Date(e.end) > new Date(),
  );
  const rsvp = useAct<unknown, { id: string; response: string }>(
    'POST',
    (v) => `/api/events/${v.id}/rsvp`,
    (v) => ({ response: v.response }),
  );
  const title =
    view === 'day'
      ? anchor.toLocaleDateString('fr-FR', {
          weekday: 'long',
          day: 'numeric',
          month: 'long',
          year: 'numeric',
        })
      : view === 'week'
        ? `${range.from.getDate()} au ${addDays(range.to, -1).getDate()} ${addDays(range.to, -1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' })}`
        : anchor.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' });
  const step = (n: number) =>
    setAnchor(
      view === 'month'
        ? new Date(anchor.getFullYear(), anchor.getMonth() + n, 1)
        : addDays(anchor, n * (view === 'week' ? 7 : 1)),
    );

  return (
    <div className="ml-agenda">
      <aside className="ml-side" aria-label="Calendriers">
        <MiniMonth anchor={anchor} onPick={setAnchor} />
        <p className="ml-eyebrow">Mes calendriers</p>
        <ul className="ml-cals">
          {calendars.data?.map((c, i) => (
            <li key={c.id}>
              <label>
                <input
                  type="checkbox"
                  checked={!hidden.includes(c.id)}
                  onChange={() =>
                    setHidden(hidden.includes(c.id) ? hidden.filter((x) => x !== c.id) : [...hidden, c.id])
                  }
                />
                <span className="ml-swatch" style={{ background: calendarColor(c, i) }} aria-hidden="true" />
                <span>
                  {c.name}
                  <br />
                  <span className="ml-sub">
                    {c.readOnly
                      ? 'Tenu par Mail, lecture seule'
                      : c.role === 'owner'
                        ? 'Personnel'
                        : c.role === 'editor'
                          ? 'Partagé, modification'
                          : 'Partagé, lecture'}
                  </span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      </aside>
      <section className="ml-calmain">
        <div className="ml-caltool">
          <button type="button" className="tk-btn" onClick={() => setAnchor(startOfDay(new Date()))}>
            Aujourd'hui
          </button>
          <button type="button" className="tk-btn" aria-label="Précédent" onClick={() => step(-1)}>
            ‹
          </button>
          <button type="button" className="tk-btn" aria-label="Suivant" onClick={() => step(1)}>
            ›
          </button>
          <h1 className="ml-h1">{title}</h1>
          <label className="ml-check">
            <input type="checkbox" checked={weekend} onChange={(e) => setWeekend(e.target.checked)} />{' '}
            Afficher le week-end
          </label>
          <span className="ml-seg" role="group" aria-label="Vue">
            {(['day', 'week', 'month'] as const).map((v) => (
              <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)}>
                {{ day: 'Jour', week: 'Semaine', month: 'Mois' }[v]}
              </button>
            ))}
          </span>
        </div>
        {pending && (
          <div className="ml-invite" role="status">
            <div>
              <strong>
                {pending.attendees.find((a) => a.organizer)?.name ?? "Quelqu'un"} vous invite :{' '}
                {pending.title}
              </strong>
              <br />
              <span className="ml-sub">
                {new Date(pending.start).toLocaleString('fr-FR', {
                  weekday: 'long',
                  day: 'numeric',
                  month: 'long',
                  hour: '2-digit',
                  minute: '2-digit',
                })}{' '}
                · {pending.attendees.length} invités
              </span>
            </div>
            <button
              type="button"
              className="tk-btn tk-btn--primary"
              onClick={() => rsvp.mutate({ id: pending.id, response: 'accepted' })}
            >
              Accepter
            </button>
            <button
              type="button"
              className="tk-btn"
              onClick={() => rsvp.mutate({ id: pending.id, response: 'tentative' })}
            >
              Peut-être
            </button>
            <button
              type="button"
              className="tk-btn"
              onClick={() => rsvp.mutate({ id: pending.id, response: 'declined' })}
            >
              Refuser
            </button>
          </div>
        )}
        <ul className="ml-legend" aria-label="Légende">
          <li>
            <span className="ml-swatch" style={{ background: COLORS[0] }} />
            Mon agenda
          </li>
          <li>
            <span className="ml-swatch ml-swatch--hatch" />
            Absence (People)
          </li>
          <li>
            <span className="ml-swatch ml-swatch--dash" />
            Échéance de tâche (Tasks)
          </li>
          <li>
            <span className="ml-swatch ml-swatch--ring" />
            Invitation en attente
          </li>
        </ul>
        {view === 'month' ? (
          <Month
            range={range}
            anchor={anchor}
            events={visible}
            color={colorOf}
            onOpen={(e) => nav(`/events/${e.id}`)}
          />
        ) : (
          <Week
            days={
              view === 'day'
                ? [anchor]
                : Array.from({ length: weekend ? 7 : 5 }, (_, i) => addDays(range.from, i))
            }
            events={visible}
            color={colorOf}
            onOpen={(e) => nav(`/events/${e.id}`)}
          />
        )}
      </section>
      {eventId && <EventPanel id={eventId} onClose={() => nav('/agenda')} />}
      {creating && (
        <NewEvent
          calendars={calendars.data ?? []}
          day={anchor}
          onClose={() => {
            setCreating(false);
            setParams({});
          }}
        />
      )}
    </div>
  );
}

function MiniMonth({ anchor, onPick }: { anchor: Date; onPick: (d: Date) => void }) {
  const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
  const start = mondayOf(first);
  const today = ymd(new Date());
  return (
    <div
      className="ml-mini"
      role="group"
      aria-label={anchor.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' })}
    >
      <div className="ml-mini__head">
        <strong>{anchor.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' })}</strong>
        <span>
          <button
            type="button"
            aria-label="Mois précédent"
            onClick={() => onPick(new Date(anchor.getFullYear(), anchor.getMonth() - 1, 1))}
          >
            ‹
          </button>
          <button
            type="button"
            aria-label="Mois suivant"
            onClick={() => onPick(new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1))}
          >
            ›
          </button>
        </span>
      </div>
      <div className="ml-mini__grid">
        {DAYS.map(([k, d]) => (
          <span key={k} className="ml-mini__dow">
            {d}
          </span>
        ))}
        {Array.from({ length: 42 }, (_, i) => {
          const d = addDays(start, i);
          return (
            <button
              key={ymd(d)}
              type="button"
              className={`${d.getMonth() !== anchor.getMonth() ? 'off' : ''} ${ymd(d) === today ? 'today' : ''} ${ymd(d) === ymd(anchor) ? 'sel' : ''}`}
              onClick={() => onPick(d)}
            >
              {d.getDate()}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function pill(e: CalEvent) {
  return e.kind === 'absence'
    ? 'absence'
    : e.kind === 'task-due'
      ? 'task'
      : e.myResponse === 'needs-action'
        ? 'pending'
        : '';
}

function Week({
  days,
  events,
  color,
  onOpen,
}: {
  days: Date[];
  events: CalEvent[];
  color: (c: string) => string;
  onOpen: (e: CalEvent) => void;
}) {
  const hours = Array.from({ length: 12 }, (_, i) => i + 8);
  return (
    <div className="ml-week" style={{ ['--cols' as string]: days.length }}>
      <div className="ml-week__head">
        <span />
        {days.map((d) => (
          <span key={ymd(d)} className={ymd(d) === ymd(new Date()) ? 'today' : ''}>
            {d.toLocaleDateString('fr-FR', { weekday: 'short' })} <strong>{d.getDate()}</strong>
          </span>
        ))}
      </div>
      <div className="ml-week__allday">
        <span className="ml-sub">Journée</span>
        {days.map((d) => (
          <div key={ymd(d)}>
            {events
              .filter(
                (e) =>
                  e.allDay && e.start <= ymd(d) && e.end > ymd(d) && (e.start === ymd(d) || d === days[0]),
              )
              .map((e) => (
                <button
                  key={e.id + ymd(d)}
                  type="button"
                  className={`ml-ev ml-ev--${pill(e)}`}
                  style={{ ['--c' as string]: color(e.calendarId) }}
                  onClick={() => onOpen(e)}
                >
                  {e.kind === 'task-due' ? 'Échéance : ' : ''}
                  {e.title}
                </button>
              ))}
          </div>
        ))}
      </div>
      <div className="ml-week__grid" style={{ height: hours.length * HOUR }}>
        <div className="ml-hours">
          {hours.map((h) => (
            <span key={h} style={{ height: HOUR }}>
              {h}:00
            </span>
          ))}
        </div>
        {days.map((d) => (
          <div key={ymd(d)} className="ml-daycol">
            {events
              .filter((e) => !e.allDay && ymd(new Date(e.start)) === ymd(d))
              .map((e) => {
                const s = new Date(e.start);
                const en = new Date(e.end);
                const top = Math.max(0, (s.getHours() + s.getMinutes() / 60 - 8) * HOUR);
                const height = Math.max(24, ((en.getTime() - s.getTime()) / 3_600_000) * HOUR - 2);
                return (
                  <button
                    key={e.id + e.start}
                    type="button"
                    className={`ml-ev ml-ev--timed ml-ev--${pill(e)}`}
                    style={{ top, height, ['--c' as string]: color(e.calendarId) }}
                    onClick={() => onOpen(e)}
                  >
                    <strong>{e.title}</strong>
                    <span>
                      {hm(s)} à {hm(en)}
                      {e.location ? `, ${e.location}` : ''}
                    </span>
                    {e.call && <span>Salle d'appel Chat</span>}
                    {e.myResponse === 'needs-action' && (
                      <span>
                        <b>Invitation en attente</b>
                      </span>
                    )}
                  </button>
                );
              })}
          </div>
        ))}
      </div>
    </div>
  );
}

function Month({
  range,
  anchor,
  events,
  color,
  onOpen,
}: {
  range: { from: Date };
  anchor: Date;
  events: CalEvent[];
  color: (c: string) => string;
  onOpen: (e: CalEvent) => void;
}) {
  return (
    <div className="ml-month">
      {DAYS.map(([k, d]) => (
        <span key={k} className="ml-mini__dow">
          {d}
        </span>
      ))}
      {Array.from({ length: 42 }, (_, i) => {
        const d = addDays(range.from, i);
        const day = events.filter((e) =>
          e.allDay ? e.start <= ymd(d) && e.end > ymd(d) : ymd(new Date(e.start)) === ymd(d),
        );
        return (
          <div key={ymd(d)} className={d.getMonth() !== anchor.getMonth() ? 'off' : ''}>
            <span className="ml-month__n">{d.getDate()}</span>
            {day.slice(0, 3).map((e) => (
              <button
                key={e.id + e.start}
                type="button"
                className={`ml-ev ml-ev--${pill(e)}`}
                style={{ ['--c' as string]: color(e.calendarId) }}
                onClick={() => onOpen(e)}
              >
                {e.title}
              </button>
            ))}
            {day.length > 3 && <span className="ml-sub">+{day.length - 3}</span>}
          </div>
        );
      })}
    </div>
  );
}

function EventPanel({ id, onClose }: { id: string; onClose: () => void }) {
  const ev = useGet<CalEvent>(`/api/events/${id}`);
  const { isEnabled } = useApps();
  const [error, setError] = useState<unknown>(null);
  const rsvp = useAct<unknown, string>('POST', `/api/events/${id}/rsvp`, (response) => ({ response }));
  const call = useAct<unknown, void>('POST', `/api/events/${id}/call`, () => ({}));
  const delCall = useAct<unknown, void>('DELETE', `/api/events/${id}/call`);
  const del = useAct<unknown, void>('DELETE', `/api/events/${id}`);
  const e = ev.data;
  return (
    <aside className="ml-panel" aria-label="Détail de l'événement">
      <button
        type="button"
        className="tk-btn tk-btn--ghost ml-panel__close"
        aria-label="Fermer"
        onClick={onClose}
      >
        ×
      </button>
      {ev.isPending && <p className="ml-empty">Chargement…</p>}
      {ev.isError && <Empty>Cet événement n'est pas accessible.</Empty>}
      {e && (
        <>
          <h2>{e.title}</h2>
          <p className="ml-sub">
            {e.allDay
              ? new Date(e.start).toLocaleDateString('fr-FR', { dateStyle: 'full' })
              : `${new Date(e.start).toLocaleString('fr-FR', { dateStyle: 'full', timeStyle: 'short' })} à ${hm(new Date(e.end))}`}
            {e.timezone ? ` · ${e.timezone}` : ''}
          </p>
          {e.location && <p>{e.location}</p>}
          {e.description && <p className="ml-pre">{e.description}</p>}
          {e.myResponse &&
            !e.attendees.some((a) => a.organizer && a.userId === e.organizerId && e.readOnly) && (
              <div className="ml-actions">
                <span className="ml-sub">
                  Votre réponse :{' '}
                  {
                    {
                      'needs-action': 'en attente',
                      accepted: 'accepté',
                      declined: 'refusé',
                      tentative: 'peut-être',
                    }[e.myResponse as string]
                  }
                </span>
                <button
                  type="button"
                  className="tk-btn tk-btn--primary"
                  onClick={() => rsvp.mutate('accepted')}
                >
                  Accepter
                </button>
                <button type="button" className="tk-btn" onClick={() => rsvp.mutate('tentative')}>
                  Peut-être
                </button>
                <button type="button" className="tk-btn" onClick={() => rsvp.mutate('declined')}>
                  Refuser
                </button>
              </div>
            )}
          <h3>Invités ({e.attendees.length})</h3>
          <ul className="ml-attendees">
            {e.attendees.map((a) => (
              <li key={a.email ?? a.userId}>
                {a.name ?? a.email} {a.organizer && <span className="ml-tag">Organisateur</span>}{' '}
                <span className="ml-sub">
                  {
                    {
                      'needs-action': 'sans réponse',
                      accepted: 'accepté',
                      declined: 'refusé',
                      tentative: 'peut-être',
                    }[a.response ?? 'needs-action']
                  }
                </span>
              </li>
            ))}
          </ul>
          {e.call ? (
            <p>
              <a className="tk-btn tk-btn--primary" href={e.call.url}>
                Rejoindre l'appel
              </a>{' '}
              <button type="button" className="tk-btn tk-btn--small" onClick={() => delCall.mutate()}>
                Retirer la salle
              </button>
            </p>
          ) : (
            isEnabled('chat') &&
            !e.readOnly && (
              <button
                type="button"
                className="tk-btn"
                onClick={() => call.mutate(undefined, { onError: setError })}
              >
                Ajouter une salle d'appel Chat
              </button>
            )
          )}
          {e.links && e.links.length > 0 && (
            <>
              <h3>Documents liés</h3>
              <ul className="ml-attendees">
                {e.links.map((l) => (
                  <li key={l.id}>
                    <a href={`/r/${l.urn}`}>{l.title ?? l.urn.split(':').slice(-2).join(' ')}</a>
                    {l.missingAccessUserIds?.length ? (
                      <span className="ml-tag">{l.missingAccessUserIds.length} invité(s) sans accès</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </>
          )}
          <ErrorLine error={error} />
          {!e.readOnly && (
            <button
              type="button"
              className="tk-btn"
              onClick={() => del.mutate(undefined, { onSuccess: onClose, onError: setError })}
            >
              Annuler l'événement
            </button>
          )}
          {e.readOnly && e.kind !== 'event' && (
            <p className="ml-note">
              Cet événement est écrit par Mail depuis une autre appli : lecture seule.
            </p>
          )}
        </>
      )}
    </aside>
  );
}

function NewEvent({ calendars, day, onClose }: { calendars: Calendar[]; day: Date; onClose: () => void }) {
  const mail = useMail();
  const nav = useNavigate();
  const { isEnabled } = useApps();
  const writable = calendars.filter((c) => !c.readOnly && c.role !== 'reader');
  const [title, setTitle] = useState('');
  const [calendarId, setCalendarId] = useState('');
  const [start, setStart] = useState(`${ymd(day)}T09:00`);
  const [end, setEnd] = useState(`${ymd(day)}T10:00`);
  const [allDay, setAllDay] = useState(false);
  const [location, setLocation] = useState('');
  const [withCall, setWithCall] = useState(false);
  const [guests, setGuests] = useState<Address[]>([]);
  const [text, setText] = useState('');
  const [slots, setSlots] = useState<Array<{ start: string; end: string; note?: string }>>([]);
  const [busy, setBusy] = useState<
    Array<{
      attendee: Address & { email?: string };
      status: string;
      blocks: Array<{ start: string; end: string; state: string }>;
    }>
  >([]);
  const [error, setError] = useState<unknown>(null);
  const sugg = useGet<Suggestion[]>(
    text.trim().length >= 2 ? `/api/contact-suggestions?q=${encodeURIComponent(text.trim())}` : null,
  );
  useEffect(() => {
    if (!calendarId && writable[0]) setCalendarId(writable[0].id);
  }, [calendarId, writable]);

  const duration = Math.max(15, Math.round((new Date(end).getTime() - new Date(start).getTime()) / 60_000));
  const find = async () => {
    const from = new Date(start);
    const to = addDays(startOfDay(from), 7);
    const attendees = guests.map((g) => (g.userId ? { userId: g.userId } : { email: g.address }));
    if (attendees.length === 0) return setError(new Error('Ajoutez au moins un invité.'));
    try {
      const body = { attendees, from: startOfDay(from).toISOString(), to: to.toISOString() };
      setSlots(
        (
          await mail.send<{ slots: typeof slots }>('POST', '/api/availability/suggestions', {
            ...body,
            durationMinutes: duration,
            count: 4,
          })
        ).slots,
      );
      setBusy(
        await mail.send('POST', '/api/availability', {
          ...body,
          to: addDays(startOfDay(from), 1).toISOString(),
        }),
      );
    } catch (e) {
      setError(e);
    }
  };
  const create = async () => {
    try {
      const e = await mail.send<CalEvent>('POST', '/api/events', {
        calendarId,
        title,
        allDay,
        start: allDay ? start.slice(0, 10) : new Date(start).toISOString(),
        end: allDay
          ? end.slice(0, 10) > start.slice(0, 10)
            ? end.slice(0, 10)
            : ymd(addDays(new Date(start), 1))
          : new Date(end).toISOString(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        location: location || undefined,
        withCall,
        attendees: guests.map((g) =>
          g.userId ? { userId: g.userId } : { email: g.address, name: g.name ?? undefined },
        ),
      });
      onClose();
      nav(`/events/${e.id}`);
    } catch (e) {
      setError(e);
    }
  };
  return (
    <div className="ml-modal" role="dialog" aria-modal="true" aria-label="Nouvel événement">
      <form
        className="ml-modal__card"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <h2>Nouvel événement</h2>
        <label className="ml-field">
          <span>Titre</span>
          <input className="tk-input" required value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="ml-field">
          <span>Agenda</span>
          <select className="tk-input" value={calendarId} onChange={(e) => setCalendarId(e.target.value)}>
            {writable.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="ml-check">
          <input type="checkbox" checked={allDay} onChange={(e) => setAllDay(e.target.checked)} /> Toute la
          journée
        </label>
        <div className="ml-row">
          <label className="ml-field">
            <span>Début</span>
            <input
              className="tk-input"
              type={allDay ? 'date' : 'datetime-local'}
              value={allDay ? start.slice(0, 10) : start}
              onChange={(e) => setStart(e.target.value)}
            />
          </label>
          <label className="ml-field">
            <span>Fin</span>
            <input
              className="tk-input"
              type={allDay ? 'date' : 'datetime-local'}
              value={allDay ? end.slice(0, 10) : end}
              onChange={(e) => setEnd(e.target.value)}
            />
          </label>
        </div>
        <label className="ml-field">
          <span>Lieu</span>
          <input className="tk-input" value={location} onChange={(e) => setLocation(e.target.value)} />
        </label>
        <div className="ml-field">
          <label htmlFor="guest">Invités</label>
          <div className="ml-chips">
            {guests.map((g) => (
              <span key={g.address} className="ml-recipient">
                {g.name ?? g.address}
                <button
                  type="button"
                  aria-label={`Retirer ${g.address}`}
                  onClick={() => setGuests(guests.filter((x) => x !== g))}
                >
                  ×
                </button>
              </span>
            ))}
            <input
              id="guest"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && /@/.test(text)) {
                  e.preventDefault();
                  setGuests([...guests, { address: text.trim() }]);
                  setText('');
                }
              }}
            />
            {sugg.data && sugg.data.length > 0 && text.length >= 2 && (
              <ul className="ml-suggest">
                {sugg.data
                  .filter((s) => s.origin !== 'group')
                  .map((s) => (
                    <li key={s.address}>
                      <button
                        type="button"
                        role="option"
                        aria-selected="false"
                        onClick={() => {
                          setGuests([...guests, { name: s.name, address: s.address, userId: s.userId }]);
                          setText('');
                        }}
                      >
                        <strong>{s.name}</strong> <span className="ml-sub">{s.address}</span>
                      </button>
                    </li>
                  ))}
              </ul>
            )}
          </div>
        </div>
        {isEnabled('chat') && (
          <label className="ml-check">
            <input type="checkbox" checked={withCall} onChange={(e) => setWithCall(e.target.checked)} />{' '}
            Ajouter une salle d'appel Chat
          </label>
        )}
        <div className="ml-planner">
          <button type="button" className="tk-btn" onClick={find}>
            Trouver un créneau
          </button>
          {slots.length > 0 && (
            <ul aria-label="Créneaux proposés">
              {slots.map((s) => (
                <li key={s.start}>
                  <button
                    type="button"
                    className="tk-btn tk-btn--small"
                    onClick={() => {
                      setStart(local(s.start));
                      setEnd(local(s.end));
                    }}
                  >
                    {new Date(s.start).toLocaleString('fr-FR', {
                      weekday: 'short',
                      day: 'numeric',
                      month: 'short',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </button>
                  {s.note && <span className="ml-sub"> {s.note}</span>}
                </li>
              ))}
            </ul>
          )}
          {busy.map((b) => (
            <p key={b.attendee.email ?? b.attendee.userId} className="ml-sub">
              {b.attendee.email ?? b.attendee.userId} :{' '}
              {b.status === 'unknown'
                ? 'disponibilité inconnue'
                : `${b.blocks.length} plage(s) occupée(s) ce jour`}
            </p>
          ))}
        </div>
        <ErrorLine error={error} />
        <div className="ml-actions">
          <button type="submit" className="tk-btn tk-btn--primary">
            Créer et inviter
          </button>
          <button type="button" className="tk-btn" onClick={onClose}>
            Annuler
          </button>
        </div>
      </form>
    </div>
  );
}
