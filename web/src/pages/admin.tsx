import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { bytes, Empty, ErrorLine, longDate, useAct, useGet } from '../lib';

const SECTIONS = [
  ['domains', 'Domaines'],
  ['mailboxes', 'Boîtes'],
  ['limits', "Limites d'envoi"],
  ['aliases', 'Alias et listes'],
  ['filter', 'Anti-spam et quarantaine'],
  ['departures', 'Départs'],
  ['migration', 'Migration Exchange Online'],
  ['export', 'Export'],
  ['audit', 'Journal'],
] as const;

export function Admin() {
  const { section = 'domains' } = useParams();
  const nav = useNavigate();
  const probe = useGet<unknown>('/api/admin/settings');
  if (probe.isError) return <Empty>L'administration de Mail est réservée aux administrateurs.</Empty>;
  return (
    <div className="ml-with-side">
      <aside className="ml-side" aria-label="Administration">
        <ul className="ml-folderlist">
          {SECTIONS.map(([k, label]) => (
            <li key={k}>
              <button
                type="button"
                className={section === k ? 'active' : ''}
                onClick={() => nav(`/admin/${k}`)}
              >
                {label}
              </button>
            </li>
          ))}
        </ul>
      </aside>
      <section>
        <h1 className="ml-h1">Administration de Mail</h1>
        <p className="ml-sub">
          Réservé aux administrateurs. Cet écran ne montre jamais le contenu d'une boîte.
        </p>
        {section === 'domains' && <Domains />}
        {section === 'mailboxes' && <Mailboxes />}
        {section === 'limits' && <Limits />}
        {section === 'aliases' && <Aliases />}
        {section === 'filter' && <Filter />}
        {section === 'departures' && <Departures />}
        {section === 'migration' && <Migration />}
        {section === 'export' && <Export />}
        {section === 'audit' && <Audit />}
      </section>
    </div>
  );
}

interface Dns {
  kind: string;
  name: string;
  value: string;
  state: string;
  hint?: string | null;
  found?: string | null;
}
interface Domain {
  name: string;
  verified: boolean;
  mailEnabled: boolean;
  primary: boolean;
  mailboxCount?: number;
  aliasCount?: number;
  listCount?: number;
}

const STATE: Record<string, string> = {
  valid: 'Valide',
  missing: 'Absent',
  invalid: 'Incorrect',
  weak: 'À renforcer',
  pending: 'Pas encore vérifié',
};

function Domains() {
  const domains = useGet<Domain[]>('/api/admin/domains');
  const [open, setOpen] = useState<string | null>(null);
  const dns = useGet<Dns[]>(open ? `/api/admin/domains/${open}/dns` : null);
  const enable = useAct<unknown, { name: string; primary?: boolean }>(
    'PUT',
    (v) => `/api/admin/domains/${v.name}`,
    (v) => ({ mailEnabled: true, ...(v.primary ? { primary: true } : {}) }),
  );
  const check = useAct<Dns[], string>(
    'POST',
    (n) => `/api/admin/domains/${n}/dns`,
    () => ({}),
  );
  return (
    <>
      <h2>Domaines</h2>
      <p className="ml-sub">
        Les adresses des salariés se terminent par le domaine de l'entreprise. Les enregistrements DNS
        protègent la réputation de vos envois.
      </p>
      <table className="ml-table">
        <thead>
          <tr>
            <th>Domaine</th>
            <th>Vérification</th>
            <th>Contenu</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {domains.data?.map((d) => (
            <tr key={d.name}>
              <td>
                <strong>{d.name}</strong> {d.primary && <span className="ml-tag">Domaine principal</span>}
              </td>
              <td>
                {d.verified ? (
                  <span className="ml-ok">Vérifié</span>
                ) : (
                  <span className="ml-warn">En attente de vérification</span>
                )}
              </td>
              <td>
                {d.mailEnabled
                  ? `${d.mailboxCount ?? 0} boîtes, ${d.aliasCount ?? 0} alias, ${d.listCount ?? 0} listes`
                  : 'Mail désactivé'}
              </td>
              <td>
                {d.mailEnabled ? (
                  <button type="button" className="tk-btn" onClick={() => setOpen(d.name)}>
                    Gérer
                  </button>
                ) : (
                  d.verified && (
                    <button
                      type="button"
                      className="tk-btn"
                      onClick={() =>
                        enable.mutate({ name: d.name, primary: !domains.data?.some((x) => x.primary) })
                      }
                    >
                      Activer Mail
                    </button>
                  )
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <ErrorLine error={enable.error} />
      {open && (
        <>
          <h3>Enregistrements DNS de {open}</h3>
          <table className="ml-table">
            <thead>
              <tr>
                <th>Enregistrement</th>
                <th>Nom</th>
                <th>Valeur</th>
                <th>Statut</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {dns.data?.map((r) => (
                <tr key={r.kind + r.name}>
                  <td>{r.kind.toUpperCase()} (TXT)</td>
                  <td>
                    <code>{r.name}</code>
                  </td>
                  <td>
                    <code className="ml-wrap">{r.value}</code>
                  </td>
                  <td>
                    <span className={r.state === 'valid' ? 'ml-ok' : 'ml-warn'}>
                      {STATE[r.state] ?? r.state}
                      {r.hint ? ` : ${r.hint}` : ''}
                    </span>
                  </td>
                  <td>
                    <button
                      type="button"
                      className="tk-btn"
                      onClick={() => navigator.clipboard?.writeText(r.value)}
                    >
                      Copier
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <button type="button" className="tk-btn" onClick={() => check.mutate(open)}>
            Vérifier maintenant
          </button>
        </>
      )}
    </>
  );
}

interface AdminBox {
  id: string;
  kind: string;
  address: string;
  userId?: string | null;
  name?: string;
  usedBytes: number;
  quotaBytes: number;
  customQuota?: boolean;
  state: string;
}

function Mailboxes() {
  const [q, setQ] = useState('');
  const list = useGet<{ items: AdminBox[] }>(
    `/api/admin/mailboxes?limit=100${q ? `&q=${encodeURIComponent(q)}` : ''}`,
  );
  const [shared, setShared] = useState(false);
  const patch = useAct<unknown, { id: string; quotaBytes: number | null }>(
    'PATCH',
    (v) => `/api/admin/mailboxes/${v.id}`,
    (v) => ({ quotaBytes: v.quotaBytes }),
  );
  const STATE_LABEL: Record<string, string> = {
    ok: 'Normal',
    'near-full': 'Presque pleine',
    full: 'Pleine',
    'send-suspended': 'Envoi suspendu',
    departed: 'Parti',
  };
  return (
    <>
      <h2>Boîtes</h2>
      <div className="ml-row">
        <input
          className="tk-input"
          type="search"
          placeholder="Rechercher une boîte"
          aria-label="Rechercher une boîte"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button type="button" className="tk-btn" onClick={() => setShared(!shared)}>
          + Boîte partagée
        </button>
      </div>
      {shared && <SharedForm onDone={() => setShared(false)} />}
      <table className="ml-table">
        <thead>
          <tr>
            <th>Adresse</th>
            <th>Utilisé</th>
            <th>Taille</th>
            <th>État</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.items.map((m) => (
            <tr key={m.id}>
              <td>
                <strong>{m.address}</strong>{' '}
                <span className="ml-sub">{m.kind === 'shared' ? 'partagée' : m.name}</span>
              </td>
              <td>{bytes(m.usedBytes)}</td>
              <td>
                {bytes(m.quotaBytes)}{' '}
                {m.customQuota && (
                  <>
                    <span className="ml-tag">propre</span>{' '}
                    <button
                      type="button"
                      className="tk-btn tk-btn--small"
                      onClick={() => patch.mutate({ id: m.id, quotaBytes: null })}
                    >
                      Par défaut
                    </button>
                  </>
                )}
                {!m.customQuota && (
                  <button
                    type="button"
                    className="tk-btn tk-btn--small"
                    onClick={() => {
                      const g = Number(window.prompt('Taille en Go', '50'));
                      if (g > 0) patch.mutate({ id: m.id, quotaBytes: Math.round(g * 1024 ** 3) });
                    }}
                  >
                    Changer
                  </button>
                )}
              </td>
              <td>
                <span className={m.state === 'ok' ? 'ml-ok' : 'ml-warn'}>
                  {STATE_LABEL[m.state] ?? m.state}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <ErrorLine error={patch.error} />
    </>
  );
}

function SharedForm({ onDone }: { onDone: () => void }) {
  const domains = useGet<Domain[]>('/api/admin/domains');
  const [localPart, setLocalPart] = useState('');
  const [name, setName] = useState('');
  const [managers, setManagers] = useState('');
  const create = useAct<unknown, void>('POST', '/api/admin/shared-mailboxes', () => ({
    localPart,
    name,
    domain: domains.data?.find((d) => d.primary)?.name ?? domains.data?.[0]?.name,
    managerIds: managers.split(/[\s,]+/).filter(Boolean),
  }));
  return (
    <form
      className="ml-card"
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate(undefined, { onSuccess: onDone });
      }}
    >
      <h3>Nouvelle boîte partagée</h3>
      <label className="ml-field">
        <span>Adresse (avant le @)</span>
        <input
          className="tk-input"
          required
          value={localPart}
          onChange={(e) => setLocalPart(e.target.value)}
          placeholder="support"
        />
      </label>
      <label className="ml-field">
        <span>Nom</span>
        <input className="tk-input" required value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="ml-field">
        <span>Responsables (identifiants ID, séparés par des virgules)</span>
        <input className="tk-input" required value={managers} onChange={(e) => setManagers(e.target.value)} />
      </label>
      <ErrorLine error={create.error} />
      <button type="submit" className="tk-btn tk-btn--primary">
        Créer
      </button>
    </form>
  );
}

interface Settings {
  defaultQuotaBytes: number;
  quotaAlertPercent: number;
  sendLimits: { minIntervalMs: number; perMinute: number };
  maxAttachmentBytes: number;
  companySignatureHtml?: string;
  antivirus?: boolean;
  antispam?: boolean;
  forbidExternalRedirect?: boolean;
  departure: { redirectDays: 60 | 90; after: 'archive' | 'delete'; autoReply: boolean };
  branding?: Record<string, unknown>;
}

function Limits() {
  const cur = useGet<Settings>('/api/admin/settings');
  const [v, setV] = useState<Settings | null>(null);
  const s = v ?? cur.data;
  const save = useAct<unknown, Settings>('PUT', '/api/admin/settings', (x) => x);
  const susp = useGet<Array<{ userId: string; since: string; reason: string }>>(
    '/api/admin/send-suspensions',
  );
  const restore = useAct<unknown, string>('DELETE', (id) => `/api/admin/send-suspensions/${id}`);
  const queue = useGet<{ waiting: number; estimatedSeconds: number; failedLastDay?: number }>(
    '/api/admin/queue',
    { refetchMs: 15_000 },
  );
  if (!s) return <p className="ml-empty">Chargement…</p>;
  const set = (patch: Partial<Settings>) => setV({ ...s, ...patch });
  return (
    <>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(s);
        }}
      >
        <h2>Limites d'envoi</h2>
        <p className="ml-sub">
          Une cadence humaine, sans limite par jour. Mail n'est pas fait pour la prospection de masse.
        </p>
        <div className="ml-row">
          <label className="ml-field">
            <span>Délai minimum entre deux mails (ms)</span>
            <input
              className="tk-input"
              type="number"
              min={0}
              value={s.sendLimits.minIntervalMs}
              onChange={(e) =>
                set({ sendLimits: { ...s.sendLimits, minIntervalMs: Number(e.target.value) } })
              }
            />
          </label>
          <label className="ml-field">
            <span>Mails par minute au plus</span>
            <input
              className="tk-input"
              type="number"
              min={1}
              value={s.sendLimits.perMinute}
              onChange={(e) => set({ sendLimits: { ...s.sendLimits, perMinute: Number(e.target.value) } })}
            />
          </label>
        </div>
        <div className="ml-row">
          <label className="ml-field">
            <span>Taille d'une boîte par défaut (Go)</span>
            <input
              className="tk-input"
              type="number"
              min={1}
              value={Math.round(s.defaultQuotaBytes / 1024 ** 3)}
              onChange={(e) => set({ defaultQuotaBytes: Number(e.target.value) * 1024 ** 3 })}
            />
          </label>
          <label className="ml-field">
            <span>Alerte à (%)</span>
            <input
              className="tk-input"
              type="number"
              min={50}
              max={100}
              value={s.quotaAlertPercent}
              onChange={(e) => set({ quotaAlertPercent: Number(e.target.value) })}
            />
          </label>
          <label className="ml-field">
            <span>Pièce jointe au plus (Mo)</span>
            <input
              className="tk-input"
              type="number"
              min={1}
              value={Math.round(s.maxAttachmentBytes / 1024 ** 2)}
              onChange={(e) => set({ maxAttachmentBytes: Number(e.target.value) * 1024 ** 2 })}
            />
          </label>
        </div>
        <label className="ml-field">
          <span>Signature de l'entreprise (HTML, imposée sous chaque signature)</span>
          <textarea
            className="tk-input"
            rows={3}
            value={s.companySignatureHtml ?? ''}
            onChange={(e) => set({ companySignatureHtml: e.target.value })}
          />
        </label>
        <label className="ml-check">
          <input
            type="checkbox"
            checked={s.forbidExternalRedirect === true}
            onChange={(e) => set({ forbidExternalRedirect: e.target.checked })}
          />{' '}
          Interdire les règles de redirection hors de l'entreprise
        </label>
        <h3>Règles de départ</h3>
        <div className="ml-row">
          <label className="ml-field">
            <span>Redirection vers le responsable</span>
            <select
              className="tk-input"
              value={s.departure.redirectDays}
              onChange={(e) =>
                set({ departure: { ...s.departure, redirectDays: Number(e.target.value) as 60 | 90 } })
              }
            >
              <option value={60}>60 jours</option>
              <option value={90}>90 jours</option>
            </select>
          </label>
          <label className="ml-field">
            <span>Ensuite</span>
            <select
              className="tk-input"
              value={s.departure.after}
              onChange={(e) =>
                set({ departure: { ...s.departure, after: e.target.value as 'archive' | 'delete' } })
              }
            >
              <option value="archive">Archiver dans Drive</option>
              <option value="delete">Supprimer</option>
            </select>
          </label>
        </div>
        <ErrorLine error={save.error} />
        <button type="submit" className="tk-btn tk-btn--primary">
          Enregistrer
        </button>
      </form>
      <h3>File des envois automatiques</h3>
      <p className="ml-sub">
        {queue.data
          ? `${queue.data.waiting} en attente, environ ${queue.data.estimatedSeconds} s pour tout envoyer, ${queue.data.failedLastDay ?? 0} échec(s) sur 24 h.`
          : '…'}
      </p>
      <h3>Comptes dont l'envoi est suspendu</h3>
      {susp.data?.length === 0 && <p className="ml-sub">Aucun.</p>}
      <ul className="ml-cards">
        {susp.data?.map((x) => (
          <li key={x.userId} className="ml-card">
            <strong>{x.userId}</strong>{' '}
            <span className="ml-sub">
              depuis le {longDate(x.since)} : {x.reason}
            </span>{' '}
            <button type="button" className="tk-btn tk-btn--small" onClick={() => restore.mutate(x.userId)}>
              Rétablir l'envoi
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

interface AliasRow {
  id: string;
  address: string;
  kind: string;
  memberCount?: number;
  teamId?: string | null;
}

function Aliases() {
  const list = useGet<AliasRow[]>('/api/admin/aliases');
  const [address, setAddress] = useState('');
  const [kind, setKind] = useState('alias');
  const [target, setTarget] = useState('');
  const boxes = useGet<{ items: AdminBox[] }>('/api/admin/mailboxes?limit=200');
  const create = useAct<unknown, void>('POST', '/api/admin/aliases', () =>
    kind === 'alias'
      ? { address, kind, targetMailboxIds: [target] }
      : { address, kind, teamId: target || null },
  );
  const del = useAct<unknown, string>('DELETE', (id) => `/api/admin/aliases/${id}`);
  return (
    <>
      <h2>Alias et listes</h2>
      <table className="ml-table">
        <thead>
          <tr>
            <th>Adresse</th>
            <th>Type</th>
            <th>Destinataires</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.data?.map((a) => (
            <tr key={a.id}>
              <td>
                <strong>{a.address}</strong>
              </td>
              <td>{a.kind === 'list' ? `Liste${a.teamId ? ' (suit une équipe)' : ''}` : 'Alias'}</td>
              <td>{a.memberCount}</td>
              <td>
                <button type="button" className="tk-btn tk-btn--small" onClick={() => del.mutate(a.id)}>
                  Supprimer
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <form
        className="ml-card"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <h3>Nouvelle adresse</h3>
        <label className="ml-field">
          <span>Adresse complète</span>
          <input
            className="tk-input"
            type="email"
            required
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
        </label>
        <label className="ml-field">
          <span>Type</span>
          <select className="tk-input" value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="alias">Alias vers une boîte</option>
            <option value="list">Liste de diffusion d'une équipe</option>
          </select>
        </label>
        {kind === 'alias' ? (
          <label className="ml-field">
            <span>Boîte</span>
            <select className="tk-input" required value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="">Choisir…</option>
              {boxes.data?.items.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.address}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label className="ml-field">
            <span>Identifiant de l'équipe</span>
            <input className="tk-input" value={target} onChange={(e) => setTarget(e.target.value)} />
          </label>
        )}
        <ErrorLine error={create.error ?? del.error} />
        <button type="submit" className="tk-btn tk-btn--primary">
          Créer
        </button>
      </form>
    </>
  );
}

function Filter() {
  const q = useGet<{
    items: Array<{
      id: string;
      sender: string;
      recipient: string;
      subject: string;
      reason: string;
      receivedAt: string;
    }>;
  }>('/api/admin/quarantine');
  const rules = useGet<{ allow: string[]; block: string[] }>('/api/admin/sender-rules');
  const [allow, setAllow] = useState<string | null>(null);
  const [block, setBlock] = useState<string | null>(null);
  const release = useAct<unknown, string>(
    'POST',
    (id) => `/api/admin/quarantine/${id}/release`,
    () => ({}),
  );
  const del = useAct<unknown, string>('DELETE', (id) => `/api/admin/quarantine/${id}`);
  const save = useAct<unknown, void>('PUT', '/api/admin/sender-rules', () => ({
    allow: (allow ?? rules.data?.allow.join('\n') ?? '').split(/\s+/).filter(Boolean),
    block: (block ?? rules.data?.block.join('\n') ?? '').split(/\s+/).filter(Boolean),
  }));
  return (
    <>
      <h2>Anti-spam et quarantaine</h2>
      <p className="ml-sub">
        Ce que le filtre a retenu, 30 jours. Vous voyez l'expéditeur et l'objet, jamais le contenu ; la
        consultation est journalisée.
      </p>
      <table className="ml-table">
        <thead>
          <tr>
            <th>Expéditeur</th>
            <th>Pour</th>
            <th>Objet</th>
            <th>Motif</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {q.data?.items.map((m) => (
            <tr key={m.id}>
              <td>{m.sender}</td>
              <td>{m.recipient}</td>
              <td>{m.subject}</td>
              <td>{{ spam: 'Indésirable', phishing: 'Hameçonnage', virus: 'Virus' }[m.reason]}</td>
              <td>
                {m.reason !== 'virus' && (
                  <button type="button" className="tk-btn tk-btn--small" onClick={() => release.mutate(m.id)}>
                    Libérer
                  </button>
                )}{' '}
                <button type="button" className="tk-btn tk-btn--small" onClick={() => del.mutate(m.id)}>
                  Supprimer
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <ErrorLine error={release.error} />
      <h3>Expéditeurs autorisés et bloqués</h3>
      <div className="ml-row">
        <label className="ml-field">
          <span>Toujours autorisés (un par ligne)</span>
          <textarea
            className="tk-input"
            rows={4}
            value={allow ?? rules.data?.allow.join('\n') ?? ''}
            onChange={(e) => setAllow(e.target.value)}
          />
        </label>
        <label className="ml-field">
          <span>Toujours bloqués (un par ligne)</span>
          <textarea
            className="tk-input"
            rows={4}
            value={block ?? rules.data?.block.join('\n') ?? ''}
            onChange={(e) => setBlock(e.target.value)}
          />
        </label>
      </div>
      <ErrorLine error={save.error} />
      <button type="button" className="tk-btn tk-btn--primary" onClick={() => save.mutate()}>
        Enregistrer les listes
      </button>
    </>
  );
}

function Departures() {
  const list =
    useGet<
      Array<{
        userId: string;
        departedOn: string;
        redirectTo: string;
        redirectUntil: string;
        then: string;
        state: string;
      }>
    >('/api/admin/departures');
  return (
    <>
      <h2>Départs</h2>
      <p className="ml-sub">
        Après le départ, la boîte redirige vers le responsable, répond automatiquement, puis est archivée dans
        Drive ou supprimée.
      </p>
      {list.data?.length === 0 && <Empty>Aucun départ en cours.</Empty>}
      <table className="ml-table">
        <thead>
          <tr>
            <th>Personne</th>
            <th>Parti le</th>
            <th>Redirigée vers</th>
            <th>Jusqu'au</th>
            <th>Ensuite</th>
            <th>État</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.map((d) => (
            <tr key={d.userId}>
              <td>{d.userId}</td>
              <td>{d.departedOn}</td>
              <td>{d.redirectTo}</td>
              <td>{d.redirectUntil}</td>
              <td>{d.then === 'archive' ? 'Archivage' : 'Suppression'}</td>
              <td>{{ redirecting: 'Redirection', archived: 'Archivée', deleted: 'Supprimée' }[d.state]}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

interface MigrationData {
  id: string;
  status: string;
  progress?: number;
  createdAt: string;
  mailboxes: Array<{
    userId: string;
    status: string;
    messagesCopied?: number;
    messagesTotal?: number;
    error?: string | null;
  }>;
}

function Migration() {
  const list = useGet<MigrationData[]>('/api/admin/migrations', { refetchMs: 5000 });
  const [f, setF] = useState({ tenantId: '', clientId: '', vaultSecretUrn: '', userIds: '' });
  const start = useAct<unknown, void>('POST', '/api/admin/migrations', () => ({
    source: 'exchange-online',
    tenantId: f.tenantId,
    clientId: f.clientId,
    vaultSecretUrn: f.vaultSecretUrn,
    userIds: f.userIds.split(/[\s,]+/).filter(Boolean),
  }));
  const retry = useAct<unknown, { id: string; userId: string }>(
    'POST',
    (v) => `/api/admin/migrations/${v.id}/mailboxes/${v.userId}/retry`,
    () => ({}),
  );
  return (
    <>
      <h2>Migration depuis Exchange Online</h2>
      <p className="ml-sub">
        Boîtes, agendas et contacts, une boîte à la fois, avec reprise après erreur. Le secret de
        l'application est lu dans Vault.
      </p>
      <form
        className="ml-card"
        onSubmit={(e) => {
          e.preventDefault();
          start.mutate();
        }}
      >
        <label className="ml-field">
          <span>Identifiant du tenant</span>
          <input
            className="tk-input"
            required
            value={f.tenantId}
            onChange={(e) => setF({ ...f, tenantId: e.target.value })}
          />
        </label>
        <label className="ml-field">
          <span>Identifiant de l'application</span>
          <input
            className="tk-input"
            required
            value={f.clientId}
            onChange={(e) => setF({ ...f, clientId: e.target.value })}
          />
        </label>
        <label className="ml-field">
          <span>Secret dans Vault (URN)</span>
          <input
            className="tk-input"
            required
            value={f.vaultSecretUrn}
            onChange={(e) => setF({ ...f, vaultSecretUrn: e.target.value })}
          />
        </label>
        <label className="ml-field">
          <span>Personnes à migrer (identifiants ID)</span>
          <input
            className="tk-input"
            required
            value={f.userIds}
            onChange={(e) => setF({ ...f, userIds: e.target.value })}
          />
        </label>
        <ErrorLine error={start.error ?? retry.error} />
        <button type="submit" className="tk-btn tk-btn--primary">
          Lancer la migration
        </button>
      </form>
      {list.data?.map((m) => (
        <div key={m.id} className="ml-card">
          <strong>
            {{ running: 'En cours', done: 'Terminée', failed: 'Échec', partial: 'Partielle' }[m.status]}
          </strong>{' '}
          <span className="ml-sub">{longDate(m.createdAt)}</span>{' '}
          <progress max={1} value={m.progress ?? 0} aria-label="Avancement" />
          <ul className="ml-attendees">
            {m.mailboxes.map((b) => (
              <li key={b.userId}>
                {b.userId} : {b.status} ({b.messagesCopied ?? 0}/{b.messagesTotal ?? 0}){' '}
                {b.error && <span className="tk-error">{b.error}</span>}{' '}
                {b.status === 'error' && (
                  <button
                    type="button"
                    className="tk-btn tk-btn--small"
                    onClick={() => retry.mutate({ id: m.id, userId: b.userId })}
                  >
                    Reprendre
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </>
  );
}

function Export() {
  const [format, setFormat] = useState('mbox');
  const [scope, setScope] = useState<'all' | 'userId'>('all');
  const [userId, setUserId] = useState('');
  const [job, setJob] = useState<string | null>(null);
  const start = useAct<{ id: string }, void>('POST', '/api/admin/exports', () => ({
    format,
    scope: scope === 'all' ? { all: true } : { userId },
  }));
  const status = useGet<{ status: string; fileUrn?: string | null; linkExpiresAt?: string | null }>(
    job ? `/api/admin/exports/${job}` : null,
    { refetchMs: 2000 },
  );
  return (
    <>
      <h2>Export</h2>
      <p className="ml-sub">
        Un fichier dans votre Drive, avec un lien valable 7 jours. La personne n'est pas prévenue ; l'export
        est journalisé.
      </p>
      <form
        className="ml-card"
        onSubmit={(e) => {
          e.preventDefault();
          start.mutate(undefined, { onSuccess: (r) => setJob(r.id) });
        }}
      >
        <label className="ml-field">
          <span>Format</span>
          <select className="tk-input" value={format} onChange={(e) => setFormat(e.target.value)}>
            <option value="mbox">Courrier (mbox)</option>
            <option value="ics">Agendas (iCalendar)</option>
            <option value="vcf">Contacts (vCard)</option>
          </select>
        </label>
        <label className="ml-field">
          <span>De qui</span>
          <select
            className="tk-input"
            value={scope}
            onChange={(e) => setScope(e.target.value as 'all' | 'userId')}
          >
            <option value="all">Toute l'entreprise</option>
            <option value="userId">Une personne</option>
          </select>
        </label>
        {scope === 'userId' && (
          <label className="ml-field">
            <span>Identifiant ID</span>
            <input className="tk-input" required value={userId} onChange={(e) => setUserId(e.target.value)} />
          </label>
        )}
        <ErrorLine error={start.error} />
        <button type="submit" className="tk-btn tk-btn--primary">
          Lancer l'export
        </button>
      </form>
      {status.data && (
        <p className="ml-note" role="status">
          {
            {
              running: 'Export en cours…',
              done: 'Export terminé : le fichier est dans votre Drive.',
              failed: "L'export a échoué.",
            }[status.data.status]
          }
          {status.data.linkExpiresAt ? ` Lien valable jusqu'au ${longDate(status.data.linkExpiresAt)}.` : ''}
        </p>
      )}
    </>
  );
}

function Audit() {
  const list = useGet<{
    items: Array<{ id: string; at: string; type: string; actorId: string; detail?: Record<string, unknown> }>;
  }>('/api/admin/audit?limit=100');
  return (
    <>
      <h2>Journal</h2>
      <table className="ml-table">
        <thead>
          <tr>
            <th>Quand</th>
            <th>Quoi</th>
            <th>Qui</th>
            <th>Détail</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.items.map((a) => (
            <tr key={a.id}>
              <td>{longDate(a.at)}</td>
              <td>
                <code>{a.type}</code>
              </td>
              <td>{a.actorId}</td>
              <td className="ml-sub">{a.detail ? JSON.stringify(a.detail) : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
