import { useQuery } from '@tanstack/react-query';
import { useApi } from '@tunako/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import {
  type Address,
  bytes,
  type Draft,
  ErrorLine,
  type Identity,
  type Suggestion,
  useGet,
  useMail,
} from '../lib';

interface DriveFile {
  id: string;
  urn: string;
  name: string;
  size: number;
  updatedAt?: string;
}

function Recipients({
  label,
  value,
  onChange,
}: {
  label: string;
  value: Address[];
  onChange: (v: Address[]) => void;
}) {
  const [text, setText] = useState('');
  const sugg = useGet<Suggestion[]>(
    text.trim().length >= 2 ? `/api/contact-suggestions?q=${encodeURIComponent(text.trim())}` : null,
  );
  const add = (a: Address) => {
    if (a.address && !value.some((v) => v.address.toLowerCase() === a.address.toLowerCase()))
      onChange([...value, a]);
    setText('');
  };
  const commit = () => {
    const t = text.trim().replace(/[;,]$/, '');
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)) add({ address: t });
  };
  return (
    <div className="ml-field">
      <label htmlFor={`rcpt-${label}`}>{label}</label>
      <div className="ml-chips">
        {value.map((a) => (
          <span key={a.address} className="ml-recipient">
            {a.name ?? a.address}
            <button
              type="button"
              aria-label={`Retirer ${a.address}`}
              onClick={() => onChange(value.filter((v) => v !== a))}
            >
              ×
            </button>
          </span>
        ))}
        <input
          id={`rcpt-${label}`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
              e.preventDefault();
              commit();
            }
          }}
          onBlur={commit}
          aria-autocomplete="list"
        />
        {sugg.data && sugg.data.length > 0 && text.trim().length >= 2 && (
          <ul className="ml-suggest" aria-label="Suggestions">
            {sugg.data.map((s) => (
              <li key={s.address + s.origin}>
                <button
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    if (s.origin === 'group') {
                      for (const a of s.address.split(', ')) add({ address: a });
                    } else add({ name: s.name, address: s.address, userId: s.userId });
                  }}
                >
                  <strong>{s.name}</strong> <span className="ml-sub">{s.address}</span>{' '}
                  <span className="ml-tag">
                    {{
                      directory: 'Annuaire',
                      contact: 'Contact',
                      group: 'Groupe',
                      'drive-share': 'Partage Drive',
                    }[s.origin] ?? s.origin}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function Editor({ html, onChange }: { html: string; onChange: (h: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const first = useRef(true);
  useEffect(() => {
    if (ref.current && first.current) {
      ref.current.innerHTML = html;
      first.current = false;
    }
  }, [html]);
  const cmd = (c: string, v?: string) => {
    ref.current?.focus();
    document.execCommand(c, false, v);
    onChange(ref.current?.innerHTML ?? '');
  };
  return (
    <div className="ml-editor">
      <div className="ml-toolbar" role="toolbar" aria-label="Mise en forme">
        <button type="button" aria-label="Gras" onClick={() => cmd('bold')}>
          <b>B</b>
        </button>
        <button type="button" aria-label="Italique" onClick={() => cmd('italic')}>
          <i>I</i>
        </button>
        <button type="button" aria-label="Souligné" onClick={() => cmd('underline')}>
          <u>U</u>
        </button>
        <button type="button" aria-label="Liste à puces" onClick={() => cmd('insertUnorderedList')}>
          •
        </button>
        <button type="button" aria-label="Liste numérotée" onClick={() => cmd('insertOrderedList')}>
          1.
        </button>
        <button
          type="button"
          aria-label="Lien"
          onClick={() => {
            const u = window.prompt('Adresse du lien');
            if (u) cmd('createLink', u);
          }}
        >
          🔗
        </button>
      </div>
      <div
        ref={ref}
        className="ml-editor__body"
        contentEditable
        tabIndex={0}
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label="Message"
        onInput={() => onChange(ref.current?.innerHTML ?? '')}
      />
    </div>
  );
}

export function Compose() {
  const nav = useNavigate();
  const mail = useMail();
  const drive = useApi('drive');
  const [params] = useSearchParams();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [asCopy, setAsCopy] = useState(false);
  const [driveQ, setDriveQ] = useState('');
  const [sending, setSending] = useState(false);
  const identities = useGet<Identity[]>('/api/identities');
  const created = useRef(false);

  useEffect(() => {
    if (created.current) return;
    created.current = true;
    const id = params.get('draft');
    (id ? mail.send<Draft>('GET', `/api/drafts/${id}`) : mail.send<Draft>('POST', '/api/drafts', {})).then(
      setDraft,
      setError,
    );
  }, [mail, params]);

  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const save = useCallback(
    (next: Draft) => {
      setDraft(next);
      clearTimeout(timer.current);
      // Saved as the person types, a moment after they stop.
      timer.current = setTimeout(() => {
        mail
          .send<Draft>('PUT', `/api/drafts/${next.id}`, {
            identityId: next.identityId,
            to: next.to,
            cc: next.cc,
            bcc: next.bcc,
            subject: next.subject,
            bodyHtml: next.bodyHtml,
          })
          .then(
            () => setSaved(new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })),
            setError,
          );
      }, 700);
    },
    [mail],
  );

  const files = useQuery({
    queryKey: ['drive-files', driveQ],
    queryFn: () => drive.get<DriveFile[]>(`/api/files${driveQ ? `?q=${encodeURIComponent(driveQ)}` : ''}`),
    retry: false,
  });

  if (!draft)
    return <p className="ml-empty">{error ? <ErrorLine error={error} /> : 'Préparation du brouillon…'}</p>;
  const attach = async (f: DriveFile) => {
    try {
      const a = await mail.send<{
        id: string;
        name: string;
        fileUrn: string;
        size: number;
        mode: 'link' | 'copy';
        autoLinked?: boolean;
        shareWarnings?: Array<{ address: string }>;
      }>('POST', `/api/drafts/${draft.id}/attachments`, { fileUrn: f.urn, mode: asCopy ? 'copy' : 'link' });
      setDraft({ ...draft, attachments: [...draft.attachments, a] });
      setWarnings(a.shareWarnings?.map((w) => w.address) ?? []);
    } catch (e) {
      setError(e);
    }
  };
  const detach = async (id: string) => {
    await mail.send('DELETE', `/api/drafts/${draft.id}/attachments/${id}`);
    setDraft({ ...draft, attachments: draft.attachments.filter((a) => a.id !== id) });
  };
  const send = async () => {
    setSending(true);
    setError(null);
    try {
      clearTimeout(timer.current);
      await mail.send('PUT', `/api/drafts/${draft.id}`, {
        identityId: draft.identityId,
        to: draft.to,
        cc: draft.cc,
        bcc: draft.bcc,
        subject: draft.subject,
        bodyHtml: draft.bodyHtml,
      });
      const r = await mail.send<{ shareWarnings?: unknown[] }>('POST', `/api/drafts/${draft.id}/send`);
      if (r.shareWarnings?.length)
        window.alert(
          'Le message est parti, mais le partage de certains fichiers a échoué pour au moins un destinataire.',
        );
      nav('/');
    } catch (e) {
      setError(e);
    } finally {
      setSending(false);
    }
  };
  const discard = async () => {
    await mail.send('DELETE', `/api/drafts/${draft.id}`).catch(() => undefined);
    nav('/');
  };

  return (
    <div className="ml-compose">
      <section className="ml-compose__main" aria-label="Nouveau message">
        <header className="ml-compose__head">
          <h1 className="ml-h1">Nouveau message</h1>
          <span className="ml-sub" aria-live="polite">
            {saved ? `Brouillon enregistré à ${saved}` : ''}
          </span>
          <button
            type="button"
            className="tk-btn tk-btn--ghost"
            aria-label="Fermer et supprimer le brouillon"
            onClick={discard}
          >
            ×
          </button>
        </header>
        <div className="ml-field">
          <label htmlFor="from">De</label>
          <select
            id="from"
            className="tk-input"
            value={draft.identityId}
            onChange={(e) => save({ ...draft, identityId: e.target.value })}
          >
            {identities.data?.map((i) => (
              <option key={i.id} value={i.id}>
                {i.name ? `${i.name}, ` : ''}
                {i.address}
              </option>
            ))}
          </select>
        </div>
        <Recipients label="À" value={draft.to} onChange={(to) => save({ ...draft, to })} />
        <Recipients label="Cc" value={draft.cc} onChange={(cc) => save({ ...draft, cc })} />
        <Recipients label="Cci" value={draft.bcc} onChange={(bcc) => save({ ...draft, bcc })} />
        <div className="ml-field">
          <label htmlFor="subject">Objet</label>
          <input
            id="subject"
            className="tk-input"
            value={draft.subject}
            onChange={(e) => save({ ...draft, subject: e.target.value })}
          />
        </div>
        <Editor html={draft.bodyHtml} onChange={(bodyHtml) => save({ ...draft, bodyHtml })} />
        <p className="ml-note">
          <span className="ml-tag">Non modifiable</span> La signature de l'entreprise, imposée par
          l'administrateur, est ajoutée sous la vôtre.
        </p>
        <p className="ml-eyebrow">
          Pièces jointes ({draft.attachments.length}){' '}
          <span className="ml-sub">
            Joindre depuis Drive crée un lien avec les droits adaptés aux destinataires.
          </span>
        </p>
        <ul className="ml-atts">
          {draft.attachments.map((a) => (
            <li key={a.id} className="ml-att">
              {a.name} · {bytes(a.size)} ·{' '}
              <span className="ml-tag">
                {a.mode === 'copy'
                  ? 'Copie jointe'
                  : a.autoLinked
                    ? 'Trop gros : envoyé en lien'
                    : 'Sera envoyé en lien'}
              </span>
              <button type="button" className="tk-btn tk-btn--small" onClick={() => detach(a.id)}>
                Retirer
              </button>
            </li>
          ))}
        </ul>
        {warnings.length > 0 && (
          <p className="ml-note">
            Ces destinataires n'ont pas encore accès au fichier, il leur sera partagé à l'envoi :{' '}
            {warnings.join(', ')}.
          </p>
        )}
        <ErrorLine error={error} />
        <div className="ml-compose__foot">
          <button
            type="button"
            className="tk-btn tk-btn--primary"
            disabled={sending || draft.to.length + draft.cc.length + draft.bcc.length === 0}
            onClick={send}
          >
            Envoyer
          </button>
          <button type="button" className="tk-btn" onClick={() => nav('/')}>
            Fermer, le brouillon est gardé
          </button>
        </div>
      </section>
      <aside className="ml-drivepanel" aria-label="Joindre depuis Drive">
        <h2>Joindre depuis Drive</h2>
        <input
          className="tk-input"
          type="search"
          placeholder="Rechercher dans Drive"
          aria-label="Rechercher dans Drive"
          value={driveQ}
          onChange={(e) => setDriveQ(e.target.value)}
        />
        <label className="ml-check">
          <input type="checkbox" checked={asCopy} onChange={(e) => setAsCopy(e.target.checked)} /> Joindre une
          copie (pour un destinataire qui ne peut pas utiliser un lien)
        </label>
        <ul className="ml-driveitems">
          {files.isError && <li className="ml-empty">Drive ne répond pas.</li>}
          {files.data?.map((f) => {
            const on = draft.attachments.some((a) => a.fileUrn === f.urn);
            return (
              <li key={f.id}>
                <span>
                  <strong>{f.name}</strong>
                  <br />
                  <span className="ml-sub">{bytes(f.size)}</span>
                </span>
                {on ? (
                  <span className="ml-tag">Joint</span>
                ) : (
                  <button type="button" className="tk-btn tk-btn--small" onClick={() => attach(f)}>
                    Joindre
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </aside>
    </div>
  );
}
