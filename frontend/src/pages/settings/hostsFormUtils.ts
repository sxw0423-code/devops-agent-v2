import type { ManagedHostItem } from '@/api/types';
import {
  createSecretValue,
  hasEffectiveSecret,
  isSecretDirty,
  toSecretPayload,
  validateNumberRange,
  type ChipOption,
  type SecretValue,
} from '@/components/ui/form-kit';

export interface HostFormDraft {
  id: string;
  name: string;
  host: string;
  port: string;
  ssh_user: string;
  private_key: SecretValue;
  password: SecretValue;
  private_key_path: string;
  local_root_key_path: string;
  zone: string;
  roles: string[];
  cidr_tags: string[];
  enabled: boolean;
}

export const HOST_ROLE_OPTIONS: ChipOption[] = [
  {
    value: 'host_ops_bastion',
    label: '运维跳板机',
    description: '作为中转机执行主机巡检与受控变更（host_ops_bastion）',
  },
  {
    value: 'nginx',
    label: 'Nginx 管理节点',
    description: '采集拓扑并安全变更 Nginx 配置（nginx）',
  },
];

export const HOST_ROLE_LABELS: Record<string, string> = {
  host_ops_bastion: '运维跳板机',
  nginx: 'Nginx 节点',
};

export function hostItemToDraft(item?: ManagedHostItem): HostFormDraft {
  if (!item) {
    return {
      id: '',
      name: '',
      host: '',
      port: '22',
      ssh_user: 'opsadmin',
      private_key: createSecretValue(false),
      password: createSecretValue(false),
      private_key_path: '',
      local_root_key_path: '',
      zone: 'dev',
      roles: ['host_ops_bastion'],
      cidr_tags: [],
      enabled: true,
    };
  }
  const opts = (item.options && typeof item.options === 'object' ? item.options : {}) as Record<string, unknown>;
  // Backend reports has_private_key = bool(encrypted_private_key or private_key_path).
  // Only mark PEM box as saved when private_key_path is absent or host explicitly reports key saved.
  const hasSavedPem = Boolean(item.has_private_key && !item.private_key_path);
  return {
    id: item.id,
    name: item.name,
    host: item.host,
    port: String(item.port ?? 22),
    ssh_user: item.ssh_user || 'opsadmin',
    private_key: createSecretValue(hasSavedPem),
    password: createSecretValue(Boolean(item.has_password)),
    private_key_path: item.private_key_path || '',
    local_root_key_path: String(opts.local_root_key_path || ''),
    zone: item.zone || '',
    roles: [...(item.roles || [])],
    cidr_tags: [...(item.cidr_tags || [])],
    enabled: Boolean(item.enabled),
  };
}

export function hostDraftToPayload(draft: HostFormDraft) {
  const keyPayload = toSecretPayload(draft.private_key);
  const pwdPayload = toSecretPayload(draft.password);
  return {
    id: draft.id.trim(),
    name: draft.name.trim(),
    host: draft.host.trim(),
    port: Number(draft.port),
    ssh_user: draft.ssh_user.trim(),
    private_key: keyPayload.value,
    clear_private_key: keyPayload.clear,
    password: pwdPayload.value,
    clear_password: pwdPayload.clear,
    private_key_path: draft.private_key_path.trim(),
    roles: draft.roles,
    zone: draft.zone.trim(),
    cidr_tags: draft.cidr_tags,
    options: { local_root_key_path: draft.local_root_key_path.trim() },
    enabled: draft.enabled,
  };
}

export function hasNonDefaultHostAdvanced(draft: HostFormDraft): boolean {
  const defaultRolesOnly = draft.roles.length === 1 && draft.roles[0] === 'host_ops_bastion';
  return (
    draft.cidr_tags.length > 0 ||
    draft.local_root_key_path.trim().length > 0 ||
    !defaultRolesOnly ||
    (draft.zone.trim() !== '' && draft.zone.trim() !== 'dev') ||
    !draft.enabled
  );
}

export function getHostAuthPrecedence(draft: HostFormDraft): {
  active: 'pem' | 'path' | 'password' | 'none';
  shortLabel: string;
  detail: string;
  tone: 'success' | 'accent' | 'warning';
} {
  if (hasEffectiveSecret(draft.private_key)) {
    return {
      active: 'pem',
      shortLabel: '优先使用私钥登录',
      detail: '当前生效：将优先使用已保存的 SSH 私钥登录（连接时按“私钥内容 → 私钥文件 → 登录口令”顺序选用）',
      tone: 'success',
    };
  }
  if (draft.private_key_path.trim()) {
    return {
      active: 'path',
      shortLabel: '使用服务端私钥文件',
      detail: '当前生效：将使用服务端私钥文件登录（未填写私钥内容时自动读取该路径密钥）',
      tone: 'accent',
    };
  }
  if (hasEffectiveSecret(draft.password)) {
    return {
      active: 'password',
      shortLabel: '使用口令登录',
      detail: '当前生效：将使用 SSH 登录口令登录（生产环境建议改用私钥方式更安全）',
      tone: 'accent',
    };
  }
  return {
    active: 'none',
    shortLabel: '尚未配置登录凭据',
    detail: '尚未配置登录凭据，请至少填写 SSH 私钥内容、服务端私钥文件或登录口令中的一项',
    tone: 'warning',
  };
}

export function isHostDraftDirty(draft: HostFormDraft, baseline: HostFormDraft): boolean {
  return (
    draft.id !== baseline.id ||
    draft.name !== baseline.name ||
    draft.host !== baseline.host ||
    draft.port !== baseline.port ||
    draft.ssh_user !== baseline.ssh_user ||
    isSecretDirty(draft.private_key) ||
    isSecretDirty(draft.password) ||
    draft.private_key_path !== baseline.private_key_path ||
    draft.local_root_key_path !== baseline.local_root_key_path ||
    draft.zone !== baseline.zone ||
    draft.enabled !== baseline.enabled ||
    draft.roles.join(',') !== baseline.roles.join(',') ||
    draft.cidr_tags.join(',') !== baseline.cidr_tags.join(',')
  );
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
const PATH_RE = /^\/[A-Za-z0-9._/@+-]{1,255}$/;

export function validateHostField(fieldId: string, draft: HostFormDraft, isNew: boolean): string {
  if (fieldId === 'id' && isNew) {
    if (!draft.id.trim()) return '请填写主机标识';
    if (!SLUG_RE.test(draft.id.trim())) return '请使用 2~63 位小写字母、数字、- 或 _，且以字母或数字开头';
    return '';
  }
  if (fieldId === 'name') {
    return draft.name.trim() ? '' : '请填写主机名称';
  }
  if (fieldId === 'host') {
    return draft.host.trim() ? '' : '请填写主机 IP 或域名';
  }
  if (fieldId === 'port') {
    return validateNumberRange(draft.port, { min: 1, max: 65535, integer: true, required: true });
  }
  if (fieldId === 'ssh_user') {
    return draft.ssh_user.trim() ? '' : '请填写 SSH 登录用户名';
  }
  if (fieldId === 'private_key_path' && draft.private_key_path.trim()) {
    const p = draft.private_key_path.trim();
    if (!PATH_RE.test(p) || p.split('/').includes('..')) return '请填写以 / 开头的完整绝对路径，且不能包含 ..';
  }
  if (fieldId === 'local_root_key_path' && draft.local_root_key_path.trim()) {
    const p = draft.local_root_key_path.trim();
    if (!PATH_RE.test(p) || p.split('/').includes('..')) return '请填写以 / 开头的完整绝对路径，且不能包含 ..';
  }
  return '';
}

export const HOST_VALIDATION_ORDER = [
  'id',
  'name',
  'host',
  'port',
  'ssh_user',
  'private_key_path',
  'local_root_key_path',
];
