import { Field, Input, NativeSelect, Textarea } from '@/components/ui/primitives';
import { formatExternalEndpoints, parseExternalList } from './archMeta';

export interface ExternalFormState {
  peer_system_name: string;
  direction: 'downstream' | 'upstream' | 'bidirectional';
  peer_ips_text: string;
  peer_ports_text: string;
}

export const EMPTY_EXTERNAL_FORM: ExternalFormState = {
  peer_system_name: '',
  direction: 'downstream',
  peer_ips_text: '',
  peer_ports_text: '',
};

const IP_SPLIT_RE = /[\n,，;；\s]+/;
const PORT_SPLIT_RE = /[\n,，;；/\s]+/;

export function parseExternalForm(form: ExternalFormState) {
  return {
    peer_system_name: form.peer_system_name.trim(),
    direction: form.direction,
    peer_ips: parseExternalList(form.peer_ips_text, IP_SPLIT_RE),
    peer_ports: parseExternalList(form.peer_ports_text, PORT_SPLIT_RE),
  };
}

export function ExternalEndpointGrid({
  endpoints,
  label,
  className = '',
  listClassName = 'max-h-56',
}: {
  endpoints: string[];
  label: string;
  className?: string;
  listClassName?: string;
}) {
  return (
    <div className={className}>
      <div className="mb-1 text-[var(--text-subtle)]">{label}（{endpoints.length}）：</div>
      <div className={`grid gap-1 overflow-y-auto font-mono text-[10.5px] ${listClassName} ${endpoints.length >= 2 ? 'grid-cols-2' : 'grid-cols-1'}`}>
        {endpoints.map((ep, idx) => (
          <div key={idx} className="lg-card-dense truncate rounded px-2 py-1">{ep}</div>
        ))}
      </div>
    </div>
  );
}

export function ExternalSystemFields({
  form,
  onChange,
  nameError,
  namePlaceholder,
  ipsRows = 3,
  previewClassName = 'rounded-lg border border-[var(--border)] bg-[var(--surface)]/50 p-2',
  previewListClassName = 'max-h-36',
  previewLabel = '地址预览',
}: {
  form: ExternalFormState;
  onChange: (next: ExternalFormState) => void;
  nameError?: string;
  namePlaceholder?: string;
  ipsRows?: number;
  previewClassName?: string;
  previewListClassName?: string;
  previewLabel?: string;
}) {
  const parsed = parseExternalForm(form);
  const previewEndpoints = formatExternalEndpoints(parsed.peer_ips, parsed.peer_ports);
  return (
    <>
      <Field label="对端系统名称" required error={nameError || undefined}>
        <Input
          value={form.peer_system_name}
          onChange={(e) => onChange({ ...form, peer_system_name: e.target.value })}
          placeholder={namePlaceholder}
        />
      </Field>
      <Field label="交互方向">
        <NativeSelect
          value={form.direction}
          onChange={(e) => onChange({ ...form, direction: e.target.value as ExternalFormState['direction'] })}
        >
          <option value="downstream">下游被调系统</option>
          <option value="upstream">上游调用系统</option>
          <option value="bidirectional">双向交互</option>
        </NativeSelect>
      </Field>
      <Field label="对端 IP / 地址">
        <Textarea
          rows={ipsRows}
          value={form.peer_ips_text}
          onChange={(e) => onChange({ ...form, peer_ips_text: e.target.value })}
          placeholder="每行或逗号分隔，如 10.200.1.10 或 10.200.1.10:8443"
        />
      </Field>
      <Field label="对端端口">
        <Input
          value={form.peer_ports_text}
          onChange={(e) => onChange({ ...form, peer_ports_text: e.target.value })}
          placeholder="可选，多个用逗号分隔，如 443, 8443"
        />
      </Field>
      {previewEndpoints.length > 0 && (
        <ExternalEndpointGrid
          endpoints={previewEndpoints}
          label={previewLabel}
          className={previewClassName}
          listClassName={previewListClassName}
        />
      )}
    </>
  );
}
