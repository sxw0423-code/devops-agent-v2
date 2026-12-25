import type { ArchReleaseImpactLevel, ArchReleaseMailStatus, ArchReleaseTaskStatus } from '@/api/types';

export const RELEASE_IMPACT_META: Record<
  ArchReleaseImpactLevel,
  { label: string; shortLabel: string; tone: 'danger' | 'warning' | 'success' | 'neutral' }
> = {
  high: { label: '高影响 · 建议重点核对拓扑', shortLabel: '高影响', tone: 'danger' },
  medium: { label: '中影响 · 建议核对节点/依赖', shortLabel: '中影响', tone: 'warning' },
  low: { label: '低影响 · 常规确认', shortLabel: '低影响', tone: 'success' },
  unknown: { label: '待人工评估', shortLabel: '待评估', tone: 'neutral' },
};

export const RELEASE_STATUS_META: Record<
  ArchReleaseTaskStatus,
  { label: string; tone: 'warning' | 'accent' | 'success' | 'neutral' }
> = {
  pending: { label: '未确认更新', tone: 'warning' },
  in_update: { label: '拓扑更新中', tone: 'accent' },
  updated: { label: '已更新发布', tone: 'success' },
  confirmed_no_change: { label: '确认无需更新', tone: 'neutral' },
};

export const RELEASE_MAIL_META: Record<
  ArchReleaseMailStatus,
  { label: string; tone: 'neutral' | 'success' | 'danger' | 'warning' }
> = {
  pending: { label: '待发送', tone: 'neutral' },
  sent: { label: '已发信', tone: 'success' },
  failed: { label: '发信失败', tone: 'danger' },
  missing_email: { label: '缺负责人邮箱', tone: 'warning' },
  skipped: { label: '已跳过', tone: 'neutral' },
};

export const NO_CHANGE_QUICK_REASONS = [
  '仅内部代码优化，无拓扑变动',
  '仅配置或文案调整，无节点及连线变化',
  '仅缺陷修复，不涉及部署架构改动',
];
