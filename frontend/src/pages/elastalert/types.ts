export interface ElastAlertTargetItem {
  id: string;
  name: string;
  env: string;
  gateway_url: string;
  verify_tls?: boolean;
  has_token: boolean;
  default_cluster_id: string;
  status: string;
  last_cursor: number;
  last_synced_at: string | null;
  enabled: boolean;
}

export interface ElastAlertChannelItem {
  id: string;
  name: string;
  channel_type: 'alertmanager' | 'email' | 'webhook';
  config: Record<string, unknown>;
  enabled: boolean;
  updated_by?: string;
}

export interface RuleTriggerStats {
  today: number;
  yesterday: number;
  total_7d: number;
  sent_7d: number;
  error_7d: number;
  last_triggered_at: string;
  daily: Array<{ date: string; count: number }>;
}

export interface DailyStatsOverviewResponse {
  has_data: boolean;
  days: number;
  dates: string[];
  daily_totals: Array<{ date: string; count: number }>;
  today_triggers: number;
  yesterday_triggers: number;
  window_triggers: number;
  last_synced_at: string | null;
  total_rules: number;
  active_rules_count: number;
  silent_rules_count: number;
  error_rules_count: number;
  top_rules: Array<{
    rule_id: string;
    rule_name: string;
    normalized_path: string;
    system: string;
    yesterday: number;
    today: number;
    total_7d: number;
    error_7d: number;
  }>;
}

export interface ElastAlertRuleSummary {
  id: string;
  target_id: string;
  normalized_path: string;
  sha256: string;
  team: string;
  system: string;
  module: string;
  rule_name: string;
  rule_type: string;
  index_pattern: string;
  is_enabled: boolean;
  cluster_id: string;
  cluster_name?: string;
  synced_at: string | null;
  alert_subject?: string;
  notify?: string[];
  is_ump?: boolean;
  is_im_notify?: boolean;
  ump_app?: string;
  trigger_summary?: string;
  filter_preview?: string;
  health_flags?: string[];
  stats?: RuleTriggerStats;
}

export interface FormFieldSchema {
  key: string;
  pointer?: string;
  exists_in_doc?: boolean;
  section: string;
  label: string;
  widget: 'text' | 'number' | 'boolean' | 'select' | 'json' | 'textarea';
  value: unknown;
  options?: string[];
  help?: string;
  wide?: boolean;
}

export interface ElastAlertRuleDetail extends ElastAlertRuleSummary {
  redacted_yaml: string;
  parsed_meta: Record<string, unknown>;
  parsed_doc?: Record<string, unknown>;
  form_schema: {
    sections: Array<{ id: string; title: string }>;
    fields: FormFieldSchema[];
    protocol_summary?: {
      alert: unknown;
      api_version: string;
      severity: string;
      source: string;
      hosts_count: number;
      timestamp_field: string;
      alert_text_type: string;
      is_ump?: boolean;
      is_im_notify?: boolean;
      ump_app?: string;
    };
  };
}

export interface EsRoutingSummary {
  mode: 'clone_source_local' | 'explicit_prod_host' | 'inherit_global_config';
  label: string;
  cluster_id?: string;
  cluster_name?: string;
  oa_endpoint?: string;
  prod_host?: string;
  prod_port?: number;
  source_path?: string;
}

export interface ProbeHitsResponse {
  cluster_id: string;
  cluster_name: string;
  oa_endpoint: string;
  prod_es_mode: 'explicit_prod_host' | 'inherit_global_config';
  prod_es_endpoint?: string;
  index: string;
  lookback_hours: number;
  total_hits: number;
  estimated_alerts: number;
  risk_level: 'zero_hits' | 'healthy' | 'noisy' | 'storm_risk';
  recommendation: string;
  matched_indices: string[];
  samples: Array<Record<string, unknown>>;
}

export interface PatchPreviewResponse {
  action?: string;
  rule_id?: string;
  target_id: string;
  relative_path: string;
  cluster_id?: string;
  es_routing?: EsRoutingSummary;
  expected_sha256?: string;
  redacted_yaml: string;
  preview_digest: string;
  unified_diff: string;
  semantic_diff: Array<{ op?: string; path?: string; field?: string; before?: unknown; after?: unknown }>;
  validation: { ok: boolean; errors?: string[]; warnings?: string[] };
}

export interface SynthesizeFilterResponse {
  engine: string;
  rule_type?: string;
  query_string: string;
  filter: Array<Record<string, unknown>>;
  matched_terms: string[];
  excluded_terms: string[];
  positive_matched: boolean;
  negative_excluded: boolean;
  suggested_cluster_id?: string;
  suggested_cluster_name?: string;
  suggested_index?: string;
  suggested_notify?: string;
  suggested_subject: string;
  suggested_name: string;
  suggested_relative_path?: string;
  suggested_team?: string;
  suggested_system?: string;
  suggested_module?: string;
  suggested_num_events: number;
  suggested_threshold?: number;
  suggested_threshold_key?: string;
  suggested_timeframe_minutes: number;
  suggested_timeframe_unit?: 'seconds' | 'minutes' | 'hours' | 'days';
  suggested_timeframe_value?: number;
  suggested_metric_agg_type?: string;
  suggested_metric_agg_key?: string;
  suggested_compare_key?: string;
  suggested_spike_type?: 'up' | 'down' | 'both';
  suggested_match_bucket_filter?: string;
  suggested_query_key?: string;
  suggested_is_ump?: boolean;
  suggested_is_im_notify?: boolean;
  suggested_ump_app?: string;
  explanation?: string;
}

export interface SmtpSettingsResponse {
  host: string;
  port: number;
  security: 'starttls' | 'ssl' | 'none';
  username: string;
  has_password: boolean;
  from_email: string;
  from_name: string;
  verify_tls: boolean;
  timeout_seconds: number;
  configured: boolean;
}

export interface WeeklyReportConfig {
  enabled: boolean;
  weekday: number;
  send_time: string;
  timezone: string;
  target_ids: string[];
  recipients: string[];
  cc: string[];
  subject_prefix: string;
  platform_base_url?: string;
  top_n: number;
  include_ai_summary: boolean;
  sync_before_send: boolean;
  fail_on_sync_error: boolean;
}

export interface WeeklyReportWindow {
  period_key: string;
  timezone: string;
  start_date: string;
  end_date: string;
  prev_start_date: string;
  prev_end_date: string;
  week_dates: string[];
  prev_week_dates: string[];
}

export interface WeeklyReportConfigResponse {
  config: WeeklyReportConfig;
  next_run_at: string | null;
  current_window: WeeklyReportWindow;
  smtp_configured: boolean;
}

export interface WeeklyReportSummaryData extends WeeklyReportWindow {
  target_names: string[];
  target_count: number;
  has_data: boolean;
  total_sent: number;
  prev_total_sent: number;
  sent_wow_pct: number | null;
  total_triggers: number;
  prev_total_triggers: number;
  triggers_wow_pct: number | null;
  total_errors: number;
  total_rules: number;
  active_rules_count: number;
  silent_rules_count: number;
  error_rules_count: number;
  sync_warnings: string[];
  ai_summary: string;
  ai_summary_note?: string;
}

export interface WeeklyReportPreviewResponse {
  subject: string;
  report: WeeklyReportSummaryData;
  html: string;
  text: string;
}

export interface WeeklyReportDispatchLog {
  id: string;
  report_type: string;
  period_key: string;
  trigger_mode: 'scheduled' | 'manual' | 'test';
  triggered_by: string;
  recipients: string[];
  cc: string[];
  subject: string;
  status: 'running' | 'sent' | 'failed' | 'skipped';
  summary: Record<string, unknown>;
  error_detail: string;
  created_at: string | null;
  finished_at: string | null;
}


export interface HourlyTriggerBucket {
  hour: number;
  label: string;
  count: number;
  sent: number;
}

export interface RuleHourlyStatsResponse {
  ok: boolean;
  available: boolean;
  reason?: string;
  detail?: string;
  rule_name: string;
  date: string;
  timezone: string;
  day_total?: number;
  total: number;
  sent_total: number;
  peak_hour: string;
  peak_count: number;
  hours: HourlyTriggerBucket[];
}
