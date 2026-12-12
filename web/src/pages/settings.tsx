import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { ErrorLine, type Folder, type Identity, useAct, useGet, useMail } from '../lib';

const TABS = [
  ['signatures', 'Signatures'],
  ['rules', 'Règles'],
  ['auto-reply', 'Réponse automatique'],
  ['clients', 'Clients mail'],
  ['display', 'Affichage'],
] as const;

export function Settings() {
  const [params] = useSearchParams();
  const nav = useNavigate();
  const tab = params.get('tab') ?? 'signatures';
  return (
    <div className="ml-with-side">
      <aside className="ml-side" aria-label="Réglages">
        <p className="ml-eyebrow">Réglages</p>
        <ul className="ml-folderlist">
          {TABS.map(([k, label]) => (
            <li key={k}>
              <button
                type="button"
                className={tab === k ? 'active' : ''}
                onClick={() => nav(`/settings?tab=${k}`)}
              >
                {label}
              </button>
            </li>
          ))}
        </ul>
      </aside>
      <section>
        {tab === 'signatures' && <Signatures />}
        {tab === 'rules' && <Rules />}
        {tab === 'auto-reply' && <AutoReply />}
        {tab === 'clients' && <Clients />}
        {tab === 'display' && <Display />}
      </section>
    </div>
  );
}

function Signatures() {
  const ids = useGet<Identity[]>('/api/identities');
  const [html, setHtml] = useState<Record<string, string>>({});
  const save = useAct<unknown, { id: string; html: string }>(
    'PUT',
    (v) => `/api/identities/${v.id}/signature`,
    (v) => ({ html: v.html }),
  );
  return (
    <>
      <h1 className="ml-h1">Signatures</h1>
      <p className="ml-sub">
        Une signature par adresse. La signature de l'entreprise, imposée par l'administrateur, est ajoutée
        dessous.
      </p>
      {ids.data?.map((i) => (
        <div key={i.id} className="ml-card">
          <h2>{i.address}</h2>
          <textarea
            className="tk-input"
            rows={4}
            aria-label={`Signature de ${i.address}`}
            value={html[i.id] ?? i.signatureHtml ?? ''}
            onChange={(e) => setHtml({ ...html, [i.id]: e.target.value })}
          />
          {i.companySignatureHtml && (
            <p className="ml-note">
              <span className="ml-tag">Non modifiable</span> Signature de l'entreprise :{' '}
              {/* biome-ignore lint/security/noDangerouslySetInnerHtml: set by an administrator, sanitised by the server */}
              <span dangerouslySetInnerHTML={{ __html: i.companySignatureHtml }} />
            </p>
          )}
          <button
            type="button"
            className="tk-btn tk-btn--primary"
            onClick={() => save.mutate({ id: i.id, html: html[i.id] ?? i.signatureHtml ?? '' })}
          >
            Enregistrer
          </button>
        </div>
      ))}
      <ErrorLine error={save.error} />
    </>
  );
}

interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  conditions: Array<{ field: string; op: string; value: string }>;
  actions: { moveToFolderId?: string; markRead?: boolean; redirectTo?: string };
  externalRedirect?: boolean;
}

function Rules() {
  const rules = useGet<Rule[]>('/api/me/rules');
  const boxes = useGet<Array<{ id: string; kind: string }>>('/api/mailboxes');
  const box = useGet<{ folders?: Folder[] }>(boxes.data?.[0] ? `/api/mailboxes/${boxes.data[0].id}` : null);
  const [name, setName] = useState('');
  const [field, setField] = useState('from');
  const [value, setValue] = useState('');
  const [folder, setFolder] = useState('');
  const [markRead, setMarkRead] = useState(false);
  const [redirect, setRedirect] = useState('');
  const create = useAct<unknown, void>('POST', '/api/me/rules', () => ({
    name,
    conditions: [{ field, op: 'contains', value }],
    actions: {
      ...(folder ? { moveToFolderId: folder } : {}),
      ...(markRead ? { markRead: true } : {}),
      ...(redirect ? { redirectTo: redirect } : {}),
    },
  }));
  const del = useAct<unknown, string>('DELETE', (id) => `/api/me/rules/${id}`);
  return (
    <>
      <h1 className="ml-h1">Règles de tri</h1>
      <p className="ml-sub">
        Elles s'appliquent dans l'ordre, à l'arrivée des messages, dans le serveur de messagerie.
      </p>
      <ul className="ml-cards">
        {rules.data?.map((r) => (
          <li key={r.id} className="ml-card">
            <strong>{r.name}</strong>{' '}
            <span className="ml-sub">
              si{' '}
              {r.conditions
                .map(
                  (c) =>
                    `${c.field === 'from' ? "l'expéditeur" : c.field === 'to' ? 'le destinataire' : "l'objet"} contient « ${c.value} »`,
                )
                .join(' et ')}
            </span>
            {r.externalRedirect && <span className="ml-tag">Redirection hors entreprise, journalisée</span>}
            <button type="button" className="tk-btn tk-btn--small" onClick={() => del.mutate(r.id)}>
              Supprimer
            </button>
          </li>
        ))}
      </ul>
      <form
        className="ml-card"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate(undefined, {
            onSuccess: () => {
              setName('');
              setValue('');
            },
          });
        }}
      >
        <h2>Nouvelle règle</h2>
        <label className="ml-field">
          <span>Nom</span>
          <input className="tk-input" required value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="ml-row">
          <label className="ml-field">
            <span>Si</span>
            <select className="tk-input" value={field} onChange={(e) => setField(e.target.value)}>
              <option value="from">l'expéditeur contient</option>
              <option value="subject">l'objet contient</option>
              <option value="to">le destinataire contient</option>
            </select>
          </label>
          <label className="ml-field">
            <span>Valeur</span>
            <input className="tk-input" required value={value} onChange={(e) => setValue(e.target.value)} />
          </label>
        </div>
        <label className="ml-field">
          <span>Déplacer vers</span>
          <select className="tk-input" value={folder} onChange={(e) => setFolder(e.target.value)}>
            <option value="">Ne pas déplacer</option>
            {box.data?.folders?.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </label>
        <label className="ml-check">
          <input type="checkbox" checked={markRead} onChange={(e) => setMarkRead(e.target.checked)} /> Marquer
          comme lu
        </label>
        <label className="ml-field">
          <span>Rediriger vers</span>
          <input
            className="tk-input"
            type="email"
            value={redirect}
            onChange={(e) => setRedirect(e.target.value)}
          />
        </label>
        <ErrorLine error={create.error ?? del.error} />
        <button type="submit" className="tk-btn tk-btn--primary">
          Ajouter la règle
        </button>
      </form>
    </>
  );
}

interface AutoReplyData {
  enabled: boolean;
  from?: string | null;
  until?: string | null;
  subject: string;
  body: string;
  followLeave?: boolean;
  source?: string;
}

function AutoReply() {
  const cur = useGet<AutoReplyData>('/api/me/auto-reply');
  const [v, setV] = useState<AutoReplyData | null>(null);
  useEffect(() => {
    if (cur.data && !v) setV(cur.data);
  }, [cur.data, v]);
  const save = useAct<unknown, AutoReplyData>('PUT', '/api/me/auto-reply', (x) => x);
  if (!v) return <p className="ml-empty">Chargement…</p>;
  const day = (iso?: string | null) => (iso ? iso.slice(0, 10) : '');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(v);
      }}
    >
      <h1 className="ml-h1">Réponse automatique</h1>
      {v.source === 'leave' && v.enabled && (
        <p className="ml-note">Activée par votre congé validé dans People.</p>
      )}
      <label className="ml-check">
        <input
          type="checkbox"
          checked={v.enabled}
          onChange={(e) => setV({ ...v, enabled: e.target.checked })}
        />{' '}
        Activer la réponse d'absence
      </label>
      <div className="ml-row">
        <label className="ml-field">
          <span>Du</span>
          <input
            className="tk-input"
            type="date"
            value={day(v.from)}
            onChange={(e) => setV({ ...v, from: e.target.value ? `${e.target.value}T00:00:00Z` : null })}
          />
        </label>
        <label className="ml-field">
          <span>Au</span>
          <input
            className="tk-input"
            type="date"
            value={day(v.until)}
            onChange={(e) => setV({ ...v, until: e.target.value ? `${e.target.value}T23:59:59Z` : null })}
          />
        </label>
      </div>
      <label className="ml-field">
        <span>Objet</span>
        <input
          className="tk-input"
          value={v.subject}
          onChange={(e) => setV({ ...v, subject: e.target.value })}
        />
      </label>
      <label className="ml-field">
        <span>Message</span>
        <textarea
          className="tk-input"
          rows={5}
          value={v.body}
          onChange={(e) => setV({ ...v, body: e.target.value })}
        />
      </label>
      <label className="ml-check">
        <input
          type="checkbox"
          checked={v.followLeave !== false}
          onChange={(e) => setV({ ...v, followLeave: e.target.checked })}
        />{' '}
        L'activer toute seule pendant un congé validé
      </label>
      <ErrorLine error={save.error} />
      <button type="submit" className="tk-btn tk-btn--primary">
        Enregistrer
      </button>
    </form>
  );
}

interface AppPassword {
  id: string;
  name: string;
  createdAt: string;
}

function Clients() {
  const list = useGet<AppPassword[]>('/api/me/app-passwords');
  const cfg = useGet<{
    clientAccess: Array<{ protocol: string; host: string; port: number; security: string }>;
  }>('/api/config');
  const mail = useMail();
  const [name, setName] = useState('');
  const [shown, setShown] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const revoke = useAct<unknown, string>('DELETE', (id) => `/api/me/app-passwords/${id}`);
  const make = async () => {
    try {
      const r = await mail.send<{ value: string }>('POST', '/api/me/app-passwords', { name });
      setShown(r.value);
      setName('');
      list.refetch();
    } catch (e) {
      setError(e);
    }
  };
  return (
    <>
      <h1 className="ml-h1">Clients mail (Thunderbird, Apple Mail)</h1>
      <p className="ml-sub">
        Un mot de passe par appareil, révocable. Le mot de passe Tunako n'est pas accepté par IMAP, SMTP,
        CalDAV et CardDAV.
      </p>
      <ul className="ml-attendees">
        {cfg.data?.clientAccess.map((c) => (
          <li key={c.protocol}>
            <strong>{c.protocol.toUpperCase()}</strong> {c.host}:{c.port}{' '}
            <span className="ml-sub">({c.security})</span>
          </li>
        ))}
      </ul>
      <ul className="ml-cards">
        {list.data?.map((p) => (
          <li key={p.id} className="ml-card">
            <strong>{p.name}</strong>{' '}
            <span className="ml-sub">créé le {new Date(p.createdAt).toLocaleDateString('fr-FR')}</span>{' '}
            <button type="button" className="tk-btn tk-btn--small" onClick={() => revoke.mutate(p.id)}>
              Révoquer
            </button>
          </li>
        ))}
      </ul>
      <form
        className="ml-row"
        onSubmit={(e) => {
          e.preventDefault();
          void make();
        }}
      >
        <label className="ml-field">
          <span>Nom de l'appareil</span>
          <input
            className="tk-input"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Thunderbird, ordinateur de bureau"
          />
        </label>
        <button type="submit" className="tk-btn tk-btn--primary">
          Créer un mot de passe
        </button>
      </form>
      {shown && (
        <p className="ml-note" role="status">
          Copiez-le maintenant, il ne sera plus affiché : <code>{shown}</code>
        </p>
      )}
      <ErrorLine error={error} />
    </>
  );
}

function Display() {
  const cur = useGet<{ view: string; externalImages: string; defaultIdentityId?: string; language?: string }>(
    '/api/me/settings',
  );
  const save = useAct<unknown, Record<string, unknown>>('PUT', '/api/me/settings', (x) => x);
  if (!cur.data) return <p className="ml-empty">Chargement…</p>;
  return (
    <>
      <h1 className="ml-h1">Affichage</h1>
      <label className="ml-field">
        <span>Les conversations</span>
        <select
          className="tk-input"
          value={cur.data.view}
          onChange={(e) => save.mutate({ ...cur.data, view: e.target.value })}
        >
          <option value="threads">En fils</option>
          <option value="list">En liste</option>
        </select>
      </label>
      <label className="ml-field">
        <span>Images distantes</span>
        <select
          className="tk-input"
          value={cur.data.externalImages}
          onChange={(e) => save.mutate({ ...cur.data, externalImages: e.target.value })}
        >
          <option value="ask">Demander</option>
          <option value="always">Toujours afficher</option>
          <option value="never">Ne jamais afficher</option>
        </select>
      </label>
      <ErrorLine error={save.error} />
    </>
  );
}
