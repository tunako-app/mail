import { useState } from 'react';
import { type AddressBook, type Contact, Empty, ErrorLine, useAct, useGet } from '../lib';

export function Contacts() {
  const books = useGet<AddressBook[]>('/api/addressbooks');
  const [bookId, setBookId] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const book = books.data?.find((b) => b.id === bookId) ?? books.data?.[0];
  const list = useGet<{ items: Contact[] }>(
    book ? `/api/contacts?addressBookId=${book.id}&limit=100${q ? `&q=${encodeURIComponent(q)}` : ''}` : null,
  );
  const contact = list.data?.items.find((c) => c.id === selected);
  const editable =
    book &&
    (book.role === 'owner' || book.role === 'editor') &&
    book.kind !== 'directory' &&
    book.kind !== 'crm';
  return (
    <div className="ml-contacts">
      <aside className="ml-side" aria-label="Carnets d'adresses">
        <p className="ml-eyebrow">Carnets</p>
        <ul className="ml-folderlist">
          {books.data?.map((b) => (
            <li key={b.id}>
              <button
                type="button"
                className={b.id === book?.id ? 'active' : ''}
                onClick={() => {
                  setBookId(b.id);
                  setSelected(null);
                }}
              >
                <span>{b.name}</span>
                <span className="ml-count ml-count--plain">{b.contactCount ?? 0}</span>
              </button>
            </li>
          ))}
        </ul>
        {book?.kind === 'directory' && (
          <p className="ml-note">Annuaire tenu par People : il se met à jour tout seul.</p>
        )}
        {book?.kind === 'crm' && <p className="ml-note">Contacts du CRM : le CRM en est propriétaire.</p>}
      </aside>
      <section className="ml-listcol">
        <header>
          <h1 className="ml-h1">{book?.name ?? 'Contacts'}</h1>
        </header>
        <input
          className="tk-input"
          type="search"
          placeholder="Rechercher un contact"
          aria-label="Rechercher un contact"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        {editable && (
          <button type="button" className="tk-btn tk-btn--primary" onClick={() => setAdding(true)}>
            + Nouveau contact
          </button>
        )}
        <ul className="ml-threads">
          {list.data?.items.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                className={`ml-thread ${c.id === selected ? 'active' : ''}`}
                onClick={() => {
                  setSelected(c.id);
                  setAdding(false);
                }}
              >
                <span className="ml-thread__body">
                  <strong>{c.name}</strong>
                  <span className="ml-thread__snippet">
                    {c.emails?.[0]?.address ?? ''}
                    {c.organization ? ` · ${c.organization}` : ''}
                  </span>
                </span>
              </button>
            </li>
          ))}
          {list.data?.items.length === 0 && (
            <li>
              <Empty>Aucun contact.</Empty>
            </li>
          )}
        </ul>
      </section>
      <section className="ml-reading">
        {adding && book && <ContactForm bookId={book.id} onDone={() => setAdding(false)} />}
        {!adding && contact && (
          <ContactCard contact={contact} editable={!!editable} onDeleted={() => setSelected(null)} />
        )}
        {!adding && !contact && <Empty>Choisissez un contact.</Empty>}
      </section>
    </div>
  );
}

function ContactCard({
  contact: c,
  editable,
  onDeleted,
}: {
  contact: Contact;
  editable: boolean;
  onDeleted: () => void;
}) {
  const del = useAct<unknown, void>('DELETE', `/api/contacts/${c.id}`);
  return (
    <article className="ml-card">
      <h2>{c.name}</h2>
      {c.jobTitle && (
        <p className="ml-sub">
          {c.jobTitle}
          {c.organization ? `, ${c.organization}` : ''}
        </p>
      )}
      <ul className="ml-attendees">
        {c.emails?.map((e) => (
          <li key={e.address}>
            <a href={`/compose?to=${encodeURIComponent(e.address)}`}>{e.address}</a>{' '}
            {e.label && <span className="ml-tag">{e.label}</span>}
          </li>
        ))}
        {c.phones?.map((p) => (
          <li key={p.number}>
            <a href={`tel:${p.number}`}>{p.number}</a>
          </li>
        ))}
      </ul>
      {c.notes && <p className="ml-pre">{c.notes}</p>}
      {editable && (
        <button
          type="button"
          className="tk-btn"
          onClick={() => del.mutate(undefined, { onSuccess: onDeleted })}
        >
          Supprimer
        </button>
      )}
    </article>
  );
}

function ContactForm({ bookId, onDone }: { bookId: string; onDone: () => void }) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [organization, setOrganization] = useState('');
  const create = useAct<unknown, void>('POST', '/api/contacts', () => ({
    addressBookId: bookId,
    name,
    organization: organization || undefined,
    emails: email ? [{ address: email }] : [],
    phones: phone ? [{ number: phone }] : [],
  }));
  return (
    <form
      className="ml-card"
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate(undefined, { onSuccess: onDone });
      }}
    >
      <h2>Nouveau contact</h2>
      <label className="ml-field">
        <span>Nom</span>
        <input className="tk-input" required value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="ml-field">
        <span>Adresse mail</span>
        <input className="tk-input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      <label className="ml-field">
        <span>Téléphone</span>
        <input className="tk-input" value={phone} onChange={(e) => setPhone(e.target.value)} />
      </label>
      <label className="ml-field">
        <span>Société</span>
        <input className="tk-input" value={organization} onChange={(e) => setOrganization(e.target.value)} />
      </label>
      <ErrorLine error={create.error} />
      <div className="ml-actions">
        <button type="submit" className="tk-btn tk-btn--primary">
          Enregistrer
        </button>
        <button type="button" className="tk-btn" onClick={onDone}>
          Annuler
        </button>
      </div>
    </form>
  );
}
