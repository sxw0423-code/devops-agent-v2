export interface IMAggFieldConfig {
  field: string;
  label: string;
  prefix?: string;
  item_label?: string;
}

export interface IMMetricConfig {
  name: string;
  group: string;
  datasource_id: string;
  index: string;
  query: string;
  metric_type: 'standard' | 'dimension';
  calc_tps: boolean;
  success_mode: 'none' | 'terms' | 'query';
  success_field: string;
  success_codes: string[];
  success_query: string;
  agg_fields: IMAggFieldConfig[];
  agg_size: number;
  agg_label: string;
  enabled: boolean;
}

export interface IMStatDispatchLog {
  id: string;
  job_id: string;
  report_type: string;
  period_key: string;
  trigger_mode: 'scheduled' | 'manual' | 'test' | string;
  triggered_by: string;
  receivers: string[];
  subject: string;
  status: 'running' | 'sent' | 'failed' | 'skipped' | string;
  summary: Record<string, unknown>;
  error_detail: string;
  created_at: string | null;
  finished_at: string | null;
}

export interface ImStatJobItem {
  id: string;
  name: string;
  system_name: string;
  description: string;
  title_template: string;
  enabled: boolean;
  schedule_time: string;
  schedule_weekdays: number[];
  timezone: string;
  time_range: 'yesterday' | 'today' | 'last_1h';
  default_datasource_id: string;
  default_datasource_name: string;
  gateway_target_id: string;
  gateway_target_name: string;
  receivers: string[];
  format_style: 'standard' | 'grouped_compact' | 'grouped_numbered' | 'dimension';
  prepend_timestamp: boolean;
  metrics: IMMetricConfig[];
  next_run_at: string | null;
  last_run: IMStatDispatchLog | null;
  created_by: string;
  updated_by: string;
  created_at: string | null;
  updated_at: string | null;
}

export interface IMStatMetaResponse {
  datasources: Array<{ id: string; name: string; endpoint: string; enabled: boolean }>;
  gateway_targets: Array<{ id: string; name: string; env: string; status: string; enabled: boolean }>;
  presets: Array<{
    key: string;
    name: string;
    description: string;
    format_style: string;
    metric_count: number;
    has_secondary_cluster: boolean;
  }>;
}

export interface IMPreviewMetricResult {
  name: string;
  group: string;
  datasource_id: string;
  datasource_name: string;
  index: string;
  query: string;
  metric_type: string;
  count: number;
  max_tps: number;
  max_tps_time: string;
  has_success_rate: boolean;
  success_rate: number;
  dimensions: Array<{
    field: string;
    label: string;
    prefix: string;
    item_label: string;
    buckets: Array<{ key: string; doc_count: number }>;
  }>;
  error: string;
}

export interface IMPreviewResponse {
  date_label: string;
  time_range: string;
  timezone: string;
  metric_count: number;
  error_count: number;
  results: IMPreviewMetricResult[];
  rendered_text: string;
}

export const WEEKDAY_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 0, label: '周一' },
  { value: 1, label: '周二' },
  { value: 2, label: '周三' },
  { value: 3, label: '周四' },
  { value: 4, label: '周五' },
  { value: 5, label: '周六' },
  { value: 6, label: '周日' },
];

export const TIME_RANGE_LABELS: Record<string, string> = {
  yesterday: '昨日全天',
  today: '今日至今',
  last_1h: '近 1 小时',
};

export const FORMAT_STYLE_LABELS: Record<string, string> = {
  standard: '标准逐条（TPS + 时刻）',
  grouped_compact: '多分组紧凑（订单中心）',
  grouped_numbered: '多分组编号（营销活动）',
  dimension: '维度 TopN 聚合',
};

export function createEmptyMetric(): IMMetricConfig {
  return {
    name: '',
    group: '',
    datasource_id: '',
    index: '',
    query: '',
    metric_type: 'standard',
    calc_tps: true,
    success_mode: 'none',
    success_field: 'respcd.keyword',
    success_codes: [],
    success_query: '',
    agg_fields: [],
    agg_size: 100,
    agg_label: '数量',
    enabled: true,
  };
}
