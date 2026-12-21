/** Small presentational components shared by the pages. No styling library: one stylesheet, one design language. */
import { useState, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

export function Card({ title, subtitle, children, actions, flush }: { title?: ReactNode; subtitle?: ReactNode; children: ReactNode; actions?: ReactNode; flush?: boolean }) {
  return (
    <section className={`card${flush ? ' card--flush' : ''}`}>
      {(title || actions) && (
        <header className="card__head">
          <div>
            {title && <h2 className="card__title">{title}</h2>}
            {subtitle && <p className="card__subtitle">{subtitle}</p>}
          </div>
          {actions && <div className="card__actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function Button({ children, onClick, kind = 'secondary', disabled, busy, title, type = 'button' }: { children: ReactNode; onClick?: () => void; kind?: 'primary' | 'secondary' | 'danger' | 'ghost'; disabled?: boolean; busy?: boolean; title?: string; type?: 'button' | 'submit' }) {
  return (
    <button type={type} className={`btn btn--${kind}`} onClick={onClick} disabled={disabled || busy} title={title}>
      {busy && <span className="spinner" aria-hidden="true" />}
      {children}
    </button>
  );
}

export function Badge({ tone = 'neutral', children }: { tone?: 'neutral' | 'ok' | 'warn' | 'bad' | 'info'; children: ReactNode }) {
  return <span className={`badge badge--${tone}`}>{children}</span>;
}

export function Field({ label, hint, children, htmlFor, error }: { label: ReactNode; hint?: ReactNode; children: ReactNode; htmlFor?: string; error?: string }) {
  return (
    <label className="field" htmlFor={htmlFor}>
      <span className="field__label">{label}</span>
      {children}
      {error ? <span className="field__error">{error}</span> : hint ? <span className="field__hint">{hint}</span> : null}
    </label>
  );
}

export function TextInput(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={`input${props.className ? ` ${props.className}` : ''}`} />;
}

export function TextArea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={`input input--area${props.className ? ` ${props.className}` : ''}`} />;
}

export function Select({ children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select {...props} className={`input input--select${props.className ? ` ${props.className}` : ''}`}>
      {children}
    </select>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (checked: boolean) => void; label: ReactNode; disabled?: boolean }) {
  return (
    <label className="toggle">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <span className="toggle__track" aria-hidden="true" />
      <span>{label}</span>
    </label>
  );
}

export function KeyGrid({ entries }: { entries: Array<[ReactNode, ReactNode]> }) {
  return (
    <dl className="keygrid">
      {entries.map(([key, value], index) => (
        <div key={index} className="keygrid__row">
          <dt>{key}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Mono({ children }: { children: ReactNode }) {
  return <code className="mono">{children}</code>;
}

export function Notice({ tone, children }: { tone: 'info' | 'warn' | 'bad' | 'ok'; children: ReactNode }) {
  return <div className={`notice notice--${tone}`}>{children}</div>;
}

export function ErrorBox({ error }: { error: string | undefined }) {
  return error ? <Notice tone="bad">出错：{error}</Notice> : null;
}

export function Collapsible({ title, children, defaultOpen = false }: { title: ReactNode; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="collapsible">
      <button type="button" className="collapsible__head" onClick={() => setOpen((value) => !value)}>
        <span className={`collapsible__chevron${open ? ' is-open' : ''}`} aria-hidden="true" />
        {title}
      </button>
      {open && <div className="collapsible__body">{children}</div>}
    </div>
  );
}

export function JsonView({ value }: { value: unknown }) {
  return <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
}

export function Markdown({ children }: { children: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{children}</ReactMarkdown>
    </div>
  );
}

export function Tabs({ tabs, active, onChange }: { tabs: Array<{ id: string; label: ReactNode }>; active: string; onChange: (id: string) => void }) {
  return (
    <nav className="tabs" role="tablist">
      {tabs.map((tab) => (
        <button key={tab.id} type="button" role="tab" aria-selected={active === tab.id} className={`tabs__tab${active === tab.id ? ' is-active' : ''}`} onClick={() => onChange(tab.id)}>
          {tab.label}
        </button>
      ))}
    </nav>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function ProgressBar({ done, total }: { done: number; total: number }) {
  return (
    <div className="progress" role="progressbar" aria-valuenow={done} aria-valuemax={total}>
      <div className="progress__bar" style={{ width: `${total ? Math.round((done / total) * 100) : 0}%` }} />
    </div>
  );
}
