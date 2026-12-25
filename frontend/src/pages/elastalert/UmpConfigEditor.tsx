import { useMemo } from 'react';
import { Button, Field } from '@/components/ui/primitives';
import { CatalogComboInput, type ComboOption } from './OwnershipCatalogEditor';
import type { ElastAlertRuleSummary } from './types';

function buildUmpAppOptions(rules: ElastAlertRuleSummary[]): ComboOption[] {
  const m = new Map<string, { sys: string; count: number }>();
  for (const r of rules) {
    const seg = r.normalized_path.includes('/') ? r.normalized_path.split('/').slice(-2, -1)[0] || '' : '';
    const code = (r.ump_app || seg || '').trim();
    if (!code) continue;
    const prev = m.get(code);
    m.set(code, { sys: prev?.sys || r.system || '', count: (prev?.count || 0) + (r.ump_app ? 2 : 1) });
  }
  return Array.from(m.entries())
    .map(([value, v]) => ({ value, sub: v.sys || '应用编码', count: v.count }))
    .sort((a, b) => b.count - a.count);
}

export function inferDefaultUmpApp(params: { system?: string; normalizedPath?: string; rules?: ElastAlertRuleSummary[] }): string {
  const sys = (params.system || '').trim().toLowerCase();
  const list = params.rules || [];
  if (sys) {
    const hit = list.find((r) => (r.ump_app || '').trim() && (r.system || '').trim().toLowerCase() === sys);
    if (hit?.ump_app) return hit.ump_app.trim();
  }
  const path = (params.normalizedPath || '').trim();
  if (path.includes('/')) {
    const parts = path.split('/').filter(Boolean);
    if (parts.length >= 2) return parts[parts.length - 2];
  }
  return '';
}

export function UmpConfigEditor({
  isUmp,
  isImNotify,
  umpApp,
  rules = [],
  defaultAppHint = '',
  onChange,
}: {
  isUmp: boolean;
  isImNotify: boolean;
  umpApp: string;
  rules?: ElastAlertRuleSummary[];
  defaultAppHint?: string;
  onChange: (next: { isUmp: boolean; isImNotify: boolean; umpApp: string }) => void;
}) {
  const appOptions = useMemo(() => buildUmpAppOptions(rules), [rules]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant={!isUmp ? 'primary' : 'outline'} onClick={() => onChange({ isUmp: false, isImNotify: false, umpApp: '' })}>
          关闭 UMP
        </Button>
        <Button
          type="button"
          size="sm"
          variant={isUmp ? 'primary' : 'outline'}
          onClick={() => onChange({ isUmp: true, isImNotify: isUmp ? isImNotify : true, umpApp: umpApp || defaultAppHint })}
        >
          开启 UMP 接入 (is_ump=&quot;Y&quot;)
        </Button>
        {isUmp && (
          <Button
            type="button"
            size="sm"
            variant={isImNotify ? 'primary' : 'outline'}
            onClick={() => onChange({ isUmp, isImNotify: !isImNotify, umpApp })}
          >
            {isImNotify ? '✓ 同步推送 企业 IM (is_im_notify="Y")' : '不推送 企业 IM'}
          </Button>
        )}
      </div>

      {isUmp && (
        <Field label="UMP 应用编码 (alertmanager_labels.app)" hint="填写所属应用短码，如 order_api、pay_gw、billing_svc（自动联想现网配置与目录名）">
          <CatalogComboInput
            value={umpApp}
            options={appOptions}
            onChange={(nextApp) => onChange({ isUmp, isImNotify, umpApp: nextApp })}
            placeholder="输入或选择应用编码，如 order_api"
            className="font-mono text-xs"
          />
        </Field>
      )}
    </div>
  );
}
