import { useQuery } from '@tanstack/react-query';
import { RefCard, useApi, useApps, useCreateTask } from '@tunako/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import {
  Avatar,
  bytes,
  Empty,
  ErrorLine,
  type Folder,
  longDate,
  type Mailbox,
  type Message,
  shortDate,
  type Thread,
  type ThreadSummary,
  useAct,
  useGet,
  useMail,
} from '../lib';

const ICONS: Record<string, string> = {
  inbox: '▣',
  drafts: '✎',
  sent: '➤',
  archive: '▤',
  junk: '⚠',
  trash: '✕',
};
const LABELS: Record<string, string> = {
  inbox: 'Réception',
  drafts: 'Brouillons',
  sent: 'Envoyés',
  archive: 'Archives',
  junk: 'Indésirables',
  trash: 'Corbeille',
};
const ORDER = ['inbox', 'drafts', 'sent', 'archive'];

export function Courrier() {
  const { mailboxId: routeMailbox, threadId } = useParams();
  const nav = useNavigate();
  const boxes = useGet<Mailbox[]>('/api/mailboxes', { refetchMs: 30_000 });
  const threadBox = threadId ? threadId.slice(0, 36) : undefined;
  const mailboxId = routeMailbox ?? threadBox ?? boxes.data?.[0]?.id;
  const box = useGet<Mailbox>(mailboxId ? `/api/mailboxes/${mailboxId}` : null, { refetchMs: 30_000 });
  const [folderId, setFolderId] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [unread, setUnread] = useState(false);
  const [view, setView] = useState<'threads' | 'list'>('threads');

  const folders = box.data?.folders ?? [];
  const inbox = folders.find((f) => f.role === 'inbox');
  const current = folderId ?? inbox?.id ?? null;
  const params = new URLSearchParams();
  if (current && !q) params.set('folderId', current);
  if (q) params.set('q', q);
  if (unread) params.set('unread', 'true');
  params.set('view', view);
  const list = useGet<{ items: ThreadSummary[]; nextCursor: string | null }>(
    mailboxId ? `/api/mailboxes/${mailboxId}/threads?${params}` : null,
    { refetchMs: 30_000 },
  );

  if (boxes.isPending) return <p className="ml-empty">Chargement…</p>;
  if (!boxes.data?.length)
    return (
      <Empty>
        Vous n'avez pas encore de boîte mail. Elle est créée à votre arrivée par un administrateur.
      </Empty>
    );
  const mailbox = box.data ?? boxes.data[0];
  const folder = folders.find((f) => f.id === current);

  return (
    <div className="ml-courrier">
      <aside className="ml-folders" aria-label="Dossiers">
        <p className="ml-eyebrow">{mailbox.address}</p>
        <FolderList
          folders={folders}
          current={current}
          onPick={(id) => {
            setFolderId(id);
            setQ('');
            nav(mailboxId === boxes.data?.[0]?.id ? '/' : `/mailbox/${mailboxId}`);
          }}
        />
        {boxes.data.length > 1 && (
          <>
            <p className="ml-eyebrow">Boîtes partagées</p>
            <ul className="ml-folderlist">
              {boxes.data
                .filter((b) => b.kind === 'shared' || b.id !== boxes.data[0].id)
                .map((b) => (
                  <li key={b.id}>
                    <button
                      type="button"
                      className={b.id === mailboxId ? 'active' : ''}
                      onClick={() => {
                        setFolderId(null);
                        nav(`/mailbox/${b.id}`);
                      }}
                    >
                      <span>{b.address}</span>
                      {b.unreadCount > 0 && <span className="ml-count">{b.unreadCount}</span>}
                    </button>
                  </li>
                ))}
            </ul>
          </>
        )}
        <div className="ml-quota" title="Espace de la boîte">
          <span>
            {bytes(mailbox.usedBytes)} sur {bytes(mailbox.quotaBytes)}
          </span>
          <progress max={mailbox.quotaBytes} value={mailbox.usedBytes} aria-label="Espace utilisé" />
        </div>
      </aside>

      <section className="ml-listcol" aria-label="Conversations">
        <header>
          <h1 className="ml-h1">
            {q ? 'Recherche' : folder ? (folder.role ? LABELS[folder.role] : folder.name) : 'Réception'}
          </h1>
          <span className="ml-sub">
            {folder ? `${folder.unreadCount} non lus, ${folder.totalCount} conversations` : ''}
          </span>
        </header>
        <input
          className="tk-input"
          type="search"
          placeholder="Rechercher un mail, un expéditeur, une pièce jointe"
          aria-label="Rechercher dans la boîte"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <div className="ml-filters">
          <button type="button" className={`ml-chip ${unread ? '' : 'on'}`} onClick={() => setUnread(false)}>
            Tous
          </button>
          <button type="button" className={`ml-chip ${unread ? 'on' : ''}`} onClick={() => setUnread(true)}>
            Non lus
          </button>
          <span className="ml-seg" role="group" aria-label="Affichage">
            <button type="button" aria-pressed={view === 'threads'} onClick={() => setView('threads')}>
              En fils
            </button>
            <button type="button" aria-pressed={view === 'list'} onClick={() => setView('list')}>
              En liste
            </button>
          </span>
        </div>
        <ul className="ml-threads">
          {list.data?.items.map((t) => (
            <li key={t.id}>
              <button
                type="button"
                className={`ml-thread ${t.id === threadId ? 'active' : ''} ${t.unread ? 'unread' : ''}`}
                onClick={() => nav(`/threads/${t.id}`)}
              >
                <Avatar name={t.from[0]?.name ?? t.from[0]?.address ?? '?'} />
                <span className="ml-thread__body">
                  <span className="ml-thread__top">
                    <strong>
                      {t.from[0]?.name ?? t.from[0]?.address ?? 'Moi'}
                      {t.messageCount > 1 ? ` (${t.messageCount})` : ''}
                    </strong>
                    <time dateTime={t.lastMessageAt}>{shortDate(t.lastMessageAt)}</time>
                  </span>
                  <span className="ml-thread__subject">
                    {t.subject || '(sans objet)'}
                    {t.hasAttachment ? ' 📎' : ''}
                  </span>
                  <span className="ml-thread__snippet">{t.snippet}</span>
                </span>
              </button>
            </li>
          ))}
          {list.data && list.data.items.length === 0 && (
            <li>
              <Empty>{q ? 'Aucun résultat.' : 'Rien ici.'}</Empty>
            </li>
          )}
        </ul>
      </section>

      <section className="ml-reading" aria-label="Lecture">
        {threadId ? (
          <Reading threadId={threadId} folders={folders} />
        ) : (
          <Empty>Choisissez une conversation.</Empty>
        )}
      </section>
    </div>
  );
}

function FolderList({
  folders,
  current,
  onPick,
}: {
  folders: Folder[];
  current: string | null;
  onPick: (id: string) => void;
}) {
  const system = ORDER.map((r) => folders.find((f) => f.role === r)).filter((f): f is Folder => !!f);
  const own = folders.filter((f) => !f.role);
  const tail = (['junk', 'trash'] as const)
    .map((r) => folders.find((f) => f.role === r))
    .filter((f): f is Folder => !!f);
  const add = useAct<unknown, string>(
    'POST',
    () => `/api/mailboxes/${folders[0]?.id.slice(0, 36)}/folders`,
    (name) => ({ name }),
  );
  const row = (f: Folder) => (
    <li key={f.id}>
      <button type="button" className={f.id === current ? 'active' : ''} onClick={() => onPick(f.id)}>
        <span aria-hidden="true">{f.role ? ICONS[f.role] : '▢'}</span>
        <span>{f.role ? LABELS[f.role] : f.name}</span>
        {f.unreadCount > 0 && f.role !== 'drafts' && <span className="ml-count">{f.unreadCount}</span>}
      </button>
    </li>
  );
  return (
    <ul className="ml-folderlist">
      {system.map(row)}
      {own.map(row)}
      {tail.map(row)}
      <li>
        <button
          type="button"
          className="ml-newfolder"
          onClick={() => {
            const n = window.prompt('Nom du dossier');
            if (n?.trim()) add.mutate(n.trim());
          }}
        >
          + Nouveau dossier
        </button>
      </li>
    </ul>
  );
}

function Reading({ threadId, folders }: { threadId: string; folders: Folder[] }) {
  const nav = useNavigate();
  const mail = useMail();
  const thread = useGet<Thread>(`/api/threads/${threadId}`);
  const act = useAct<unknown, { action: string; folderId?: string }>('POST', '/api/thread-actions', (v) => ({
    threadIds: [threadId],
    ...v,
  }));
  const createTask = useCreateTask();
  const [error, setError] = useState<unknown>(null);
  const [sharing, setSharing] = useState(false);
  const { isEnabled } = useApps();
  const marked = useRef<string | null>(null);

  // Opening does not mark read by itself: the page asks after a moment.
  useEffect(() => {
    if (!thread.data || marked.current === threadId || !thread.data.messages.some((m) => m.unread)) return;
    const timer = setTimeout(() => {
      marked.current = threadId;
      mail
        .send('POST', '/api/thread-actions', { threadIds: [threadId], action: 'read' })
        .catch(() => undefined);
    }, 1500);
    return () => clearTimeout(timer);
  }, [thread.data, threadId, mail]);

  const t = thread.data;
  const last = t?.messages[t.messages.length - 1];
  const reply = async (mode: 'reply' | 'replyAll' | 'forward') => {
    if (!last) return;
    try {
      const d = await mail.send<{ id: string }>('POST', '/api/drafts', { inReplyTo: last.id, mode });
      nav(`/compose?draft=${d.id}`);
    } catch (e) {
      setError(e);
    }
  };
  const makeTask = async () => {
    if (!t || !createTask) return;
    try {
      const { urn } = await mail.send<{ urn: string }>('POST', `/api/threads/${threadId}/reference`);
      await createTask.mutateAsync({ title: t.subject, sourceUrn: urn });
      window.alert('Tâche créée.');
    } catch (e) {
      setError(e);
    }
  };
  const trash = folders.find((f) => f.role === 'trash');
  if (thread.isPending) return <p className="ml-empty">Chargement…</p>;
  if (!t || !last) return <Empty>Cette conversation n'est pas accessible.</Empty>;
  return (
    <article>
      <h2 className="ml-subject">{t.subject || '(sans objet)'}</h2>
      <div className="ml-actions" role="toolbar" aria-label="Actions">
        <button type="button" className="tk-btn tk-btn--primary" onClick={() => reply('reply')}>
          Répondre
        </button>
        <button type="button" className="tk-btn" onClick={() => reply('replyAll')}>
          Répondre à tous
        </button>
        <button type="button" className="tk-btn" onClick={() => reply('forward')}>
          Transférer
        </button>
        <button
          type="button"
          className="tk-btn"
          onClick={() => act.mutate({ action: 'archive' }, { onSuccess: () => nav('/') })}
        >
          Archiver
        </button>
        <button
          type="button"
          className="tk-btn"
          aria-label="Supprimer"
          onClick={() =>
            act.mutate(
              { action: trash && folders.find((f) => f.role === 'trash') ? 'trash' : 'trash' },
              { onSuccess: () => nav('/') },
            )
          }
        >
          Supprimer
        </button>
        {isEnabled('chat') && (
          <button type="button" className="tk-btn" onClick={() => setSharing(true)}>
            Partager dans Chat
          </button>
        )}
        {createTask && (
          <button type="button" className="tk-btn" onClick={makeTask}>
            Créer une tâche
          </button>
        )}
        <button
          type="button"
          className="tk-btn"
          onClick={() => act.mutate({ action: 'spam' }, { onSuccess: () => nav('/') })}
        >
          Signaler comme indésirable
        </button>
      </div>
      <p className="ml-sub">
        {t.messages.length} message{t.messages.length > 1 ? 's' : ''}
      </p>
      <ErrorLine error={error} />
      {sharing && <ShareInChat threadId={threadId} subject={t.subject} onClose={() => setSharing(false)} />}
      {t.messages.map((m, i) => (
        <MessageView key={m.id} message={m} open={i === t.messages.length - 1} />
      ))}
    </article>
  );
}

function MessageView({ message: m, open: initiallyOpen }: { message: Message; open: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [full, setFull] = useState<Message | null>(null);
  const mail = useMail();
  const shown = full ?? m;
  const html = useMemo(
    () => ({ __html: shown.bodyHtml ?? `<pre>${(shown.bodyText ?? '').replace(/</g, '&lt;')}</pre>` }),
    [shown],
  );
  return (
    <div className={`ml-message ${open ? 'open' : ''}`}>
      <button type="button" className="ml-message__head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Avatar name={m.from.name ?? m.from.address} />
        <span className="ml-message__who">
          <strong>{m.from.name ?? m.from.address}</strong>
          {open && <span className="ml-sub"> &lt;{m.from.address}&gt;</span>}
          {open && (
            <span className="ml-sub">
              À : {m.to.map((a) => a.address).join(', ')}
              {m.cc?.length ? ` · Cc : ${m.cc.map((a) => a.address).join(', ')}` : ''}
            </span>
          )}
          {m.sentBy && <span className="ml-sub">Envoyé par {m.sentBy}</span>}
        </span>
        <time dateTime={m.date}>{longDate(m.date)}</time>
      </button>
      {open && (
        <div className="ml-message__body">
          {shown.externalImagesBlocked && (
            <p className="ml-note">
              Les images distantes sont masquées.{' '}
              <button
                type="button"
                className="tk-btn tk-btn--small"
                onClick={() =>
                  mail.send<Message>('GET', `/api/messages/${m.id}?showImages=true`).then(setFull)
                }
              >
                Afficher les images
              </button>
            </p>
          )}
          {/* The server sends HTML it has already cleaned: no script, no remote image until allowed. */}
          {/* biome-ignore lint/security/noDangerouslySetInnerHtml: sanitised by the server (sanitize-html) */}
          <div className="ml-html" dangerouslySetInnerHTML={html} />
          {m.attachments.length > 0 && (
            <>
              <p className="ml-eyebrow">Pièces jointes ({m.attachments.length})</p>
              <ul className="ml-atts">
                {m.attachments.map((a) => (
                  <li key={a.id}>
                    {a.fileUrn ? (
                      <RefCard urn={a.fileUrn} />
                    ) : (
                      <span className="ml-att">
                        {a.name} · {bytes(a.size)} ·{' '}
                        {a.status === 'saving'
                          ? 'Enregistrement dans Drive…'
                          : a.status === 'failed'
                            ? 'Non enregistrée dans Drive'
                            : a.status === 'blocked'
                              ? 'Bloquée : virus'
                              : 'Enregistrée'}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}

interface Channel {
  id: string;
  name: string;
  kind: 'public' | 'private' | 'system';
  archived: boolean;
}

/**
 * "Partager dans Chat" (MAIL-051): the thread is made citable, then a message holding its URN is posted in the channel
 * the person picks, with their own token on Chat's API. Chat shows the card; only people who may view the mailbox open it.
 */
function ShareInChat({
  threadId,
  subject,
  onClose,
}: {
  threadId: string;
  subject: string;
  onClose: () => void;
}) {
  const chat = useApi('chat');
  const mail = useMail();
  const channels = useQuery({
    queryKey: ['chat-channels'],
    queryFn: () => chat.get<Channel[]>('/api/channels'),
    retry: false,
  });
  const [channel, setChannel] = useState('');
  const [note, setNote] = useState('');
  const [done, setDone] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const choices = (channels.data ?? []).filter((c) => c.kind !== 'system' && !c.archived);
  const share = async () => {
    try {
      const { urn } = await mail.send<{ urn: string }>('POST', `/api/threads/${threadId}/reference`);
      await chat.post(`/api/channels/${channel}/messages`, {
        text: `${note ? `${note}\n` : ''}${urn}`,
        clientId: `mail-${threadId}`.slice(0, 64),
      });
      setDone(true);
    } catch (e) {
      setError(e);
    }
  };
  return (
    <div className="ml-modal" role="dialog" aria-modal="true" aria-label="Partager dans Chat">
      <form
        className="ml-modal__card"
        onSubmit={(e) => {
          e.preventDefault();
          void share();
        }}
      >
        <h2>Partager dans Chat</h2>
        <p className="ml-sub">
          {subject || '(sans objet)'}. Seules les personnes qui ont accès à cette boîte pourront ouvrir le
          message ; les autres verront une carte restreinte.
        </p>
        {channels.isError && (
          <p className="tk-error" role="alert">
            Chat ne répond pas.
          </p>
        )}
        <label className="ml-field">
          <span>Canal</span>
          <select className="tk-input" required value={channel} onChange={(e) => setChannel(e.target.value)}>
            <option value="">Choisir un canal…</option>
            {choices.map((c) => (
              <option key={c.id} value={c.id}>
                {c.kind === 'private' ? '🔒 ' : '# '}
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="ml-field">
          <span>Un mot (facultatif)</span>
          <input className="tk-input" value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        <ErrorLine error={error} />
        {done && (
          <p className="ml-note" role="status">
            Partagé dans le canal.
          </p>
        )}
        <div className="ml-actions">
          {!done && (
            <button type="submit" className="tk-btn tk-btn--primary" disabled={!channel}>
              Partager
            </button>
          )}
          <button type="button" className="tk-btn" onClick={onClose}>
            {done ? 'Fermer' : 'Annuler'}
          </button>
        </div>
      </form>
    </div>
  );
}
