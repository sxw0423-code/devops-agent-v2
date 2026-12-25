export type UserRole = 'viewer' | 'operator' | 'approver' | 'admin';

export interface PermissionItem {
  code: string;
  label: string;
}

export interface PermissionGroup {
  domain: string;
  label: string;
  items: PermissionItem[];
}

export interface PermissionCatalogResponse {
  all_permission: string;
  all_label: string;
  groups: PermissionGroup[];
}

export interface AuthUser {
  id: string;
  username: string;
  display_name: string;
  role: UserRole;
  permissions?: string[];
  is_admin?: boolean;
  auth_source: 'local' | 'ldap';
  must_change_password: boolean;
}

export interface ChatSessionSummary {
  id: string;
  title: string;
  active_domain?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ToolEventItem {
  call_id: string;
  name: string;
  ok: boolean;
  status?: 'running' | 'completed' | 'failed';
  summary: string;
  latency_ms: number;
  arguments: Record<string, unknown>;
}

export type KnowledgeCategory = 'troubleshooting' | 'runbook' | 'pitfall' | 'architecture' | 'faq';

export interface KnowledgeDraftPayload {
  scope: 'system' | 'global';
  system_id: string | null;
  category: KnowledgeCategory;
  title: string;
  tags: string[];
  content_md: string;
  source: 'manual' | 'md_import' | 'chat_draft';
  source_ref: string;
  revision?: string;
  saved_entry_id?: string;
}

export interface OpsKnowledgeEntryItem extends Omit<KnowledgeDraftPayload, 'content_md'> {
  id: string;
  system_name?: string | null;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string;
  verified_at: string;
  is_stale: boolean;
  can_edit: boolean;
  score: number;
  snippet: string;
}

export type OpsKnowledgeDetail = Omit<OpsKnowledgeEntryItem, 'score' | 'snippet'> & KnowledgeDraftPayload;

export interface KnowledgeLibrary {
  systems: Pick<ArchSystem, 'id' | 'code' | 'name' | 'can_edit'>[];
  can_manage_global: boolean;
  items: OpsKnowledgeEntryItem[];
}

export interface ArtifactCardData {
  kind:
    | 'timeline_evidence'
    | 'diff_proposal'
    | 'batch_diff_proposal'
    | 'rule_table'
    | 'playbook_select'
    | 'need_input'
    | 'playbook_draft'
    | 'knowledge_draft'
    | 'host_ops_result'
    | 'host_ops_preview'
    | 'nginx_probe_result'
    | 'nginx_change_preview';
  schema_version?: number;
  title: string;
  payload: Record<string, unknown>;
}

export interface TokenUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
}

export interface ChatMessageItem {
  id: string;
  turn_id: string;
  role: 'user' | 'assistant';
  content: string;
  thoughts: string;
  tool_events: ToolEventItem[];
  cards: ArtifactCardData[];
  status: string;
  meta?: Record<string, unknown> & { usage?: TokenUsage };
  created_at: string;
}

export interface SSEWireEvent {
  type: 'run.start' | 'plan.update' | 'thought.delta' | 'tool.call' | 'tool.result' | 'message.delta' | 'artifact.card' | 'run.done';
  turn_id: string;
  agent: string;
  data: Record<string, unknown> & { usage?: TokenUsage };
}

export type DagNodeType = 'intake' | 'query' | 'transform' | 'branch' | 'for_each' | 'llm';

export interface DagNodeModel {
  id: string;
  type: DagNodeType;
  label: string;
  position: { x: number; y: number };
  config: Record<string, unknown>;
}

export interface DagEdgeModel {
  id: string;
  source: string;
  target: string;
  source_handle: 'default' | 'true' | 'false' | 'hit' | 'miss';
  label?: string;
  condition?: Record<string, unknown> | null;
}

export interface PlaybookGraphModel {
  schema_version: number;
  nodes: DagNodeModel[];
  edges: DagEdgeModel[];
  viewport?: Record<string, unknown>;
}

export interface EsOpsRoutingProfile {
  required_input_groups?: string[][];
  param_specs?: Array<{ key: string; label: string; hint?: string }>;
  entry_probe_plan?: {
    probe_ready?: boolean;
    node_ids?: string[];
    first_query_node_id?: string;
    first_query_label?: string;
    datasource_id?: string;
    default_hours?: number;
    reason?: string;
  };
  indexed_hints?: {
    datasources?: string[];
    indices?: string[];
    literals?: string[];
  };
}

export interface EsOpsPlaybookItem {
  id: string;
  name: string;
  description: string;
  business_system?: string;
  sample_complaints?: string[];
  exclude_when?: string;
  probe_enabled?: boolean;
  routing_profile?: EsOpsRoutingProfile;
  tags: string[];
  version: number;
  enabled: boolean;
  graph: PlaybookGraphModel;
  updated_by: string;
  updated_at?: string | null;
}

export interface DatasourceItem {
  id: string;
  name: string;
  kind: 'elasticsearch' | 'mysql';
  endpoint: string;
  username: string;
  has_secret: boolean;
  options: Record<string, unknown>;
  enabled: boolean;
  updated_at?: string | null;
}

export interface ManagedHostItem {
  id: string;
  name: string;
  host: string;
  port: number;
  ssh_user: string;
  has_private_key: boolean;
  has_password?: boolean;
  private_key_path: string;
  host_key_fingerprint: string;
  host_key_trusted: boolean;
  roles: string[];
  cidr_tags: string[];
  zone: string;
  probe_version: string;
  options?: Record<string, unknown>;
  enabled: boolean;
}

export interface HostOpsParamSchema {
  key: string;
  label?: string;
  type?: 'string' | 'integer' | 'path' | 'username';
  required?: boolean;
  default?: unknown;
  pattern?: string;
  enum?: string[];
  min?: number;
  max?: number;
  allowed_prefixes?: string[];
  hint?: string;
}

export interface HostOpsActionItem {
  id: string;
  action_id: string;
  bastion_host_id: string;
  name: string;
  description: string;
  mode: 'readonly' | 'mutation';
  approval_mode: 'none' | 'confirm' | 'approval';
  runner: string;
  max_targets: number;
  timeout_seconds: number;
  params_schema: HostOpsParamSchema[];
  command_templates: string[];
  enabled: boolean;
  synced_at?: string | null;
}

export interface HostOpsScopeItem {
  id: string;
  name: string;
  bastion_host_id: string;
  cidrs: string[];
  allowed_actions: string[];
  allowed_roles: string[];
  allowed_users: string[];
  enabled: boolean;
  updated_by: string;
  updated_at?: string | null;
}

export interface HostOpsHostResult {
  host: string;
  ok: boolean;
  duration_ms?: number;
  summary?: string;
  commands?: string[];
  sections?: Record<string, string>;
  raw?: string;
}

export interface HostOpsFileDiff {
  host: string;
  file_path: string;
  diff: string;
  changed?: boolean;
  summary?: string;
}

export interface HostOpsOperationItem {
  id: string;
  bastion_host_id: string;
  bastion_name?: string;
  action_id: string;
  action_name: string;
  title: string;
  summary: string;
  targets: string[];
  params: Record<string, unknown>;
  command_previews?: string[];
  file_diffs?: HostOpsFileDiff[];
  requested_by: string;
  preview_digest: string;
  approval_mode?: 'none' | 'confirm' | 'approval';
  approval_id?: string | null;
  status: 'pending' | 'executing' | 'completed' | 'failed' | 'cancelled' | 'expired';
  version: number;
  expires_at?: string | null;
  result?: {
    ok?: boolean;
    warnings?: string[];
    duration_ms?: number;
    total_targets?: number;
    succeeded_targets?: number;
    failed_targets?: number;
    hosts?: HostOpsHostResult[];
  } | null;
  error_detail?: string;
}

export interface NginxInstanceItem {
  id: string;
  name: string;
  bastion_host_id: string;
  nodes: string[];
  conf_path: string;
  owner_username: string;
  shared_users: string[];
  probe_meta: {
    nginx_bin?: string;
    nginx_prefix?: string;
    version?: string;
    run_user?: string;
    master_user?: string;
    conf_owner?: string;
    include_patterns?: string[];
    reload_mode?: string;
    syntax_ok?: boolean;
    syntax_output?: string;
    last_probed_at?: string;
  };
  enabled: boolean;
  is_owner: boolean;
  can_manage: boolean;
  can_approve: boolean;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface NginxRouteItem {
  id: string;
  block_id: string;
  order: string;
  mod: string;
  path: string;
  target_type: string;
  target: string;
  policies: string[];
  snippet: string[];
  file_path: string;
}

export interface NginxDomainItem {
  id: string;
  block_id: string;
  name: string;
  all_names: string[];
  listen: string;
  ssl: boolean;
  routes: NginxRouteItem[];
}

export interface NginxUpstreamServerItem {
  addr: string;
  weight: number;
  max_fails: number;
  fail_timeout: string;
  state: 'active' | 'backup' | 'down';
}

export interface NginxUpstreamItem {
  name: string;
  block_id: string;
  strategy: string;
  servers: NginxUpstreamServerItem[];
  snippet: string[];
}

export interface NginxTopologyResponse {
  instance: NginxInstanceItem;
  domains: NginxDomainItem[];
  upstreams: Record<string, NginxUpstreamItem>;
  references: Record<string, string[]>;
  summary: {
    domain_count: number;
    route_count: number;
    upstream_count: number;
    backend_total: number;
    backend_active: number;
    backend_down: number;
  };
  file_count?: number;
  included_files?: string[];
  warnings?: string[];
  cached?: boolean;
  fetched_at: string;
}

export interface NginxHistoryItem {
  id: string;
  title: string;
  status: string;
  version: number;
  requester: string;
  approver?: string | null;
  risk_level: string;
  unified_diff: string;
  created_at: string;
}


export interface ArchAllocationRef {
  system_id: string;
  system_name: string;
  node_id: string;
  node_label: string;
  usage_kind: string;
}

export interface ArchHost {
  id: string;
  ciid: string;
  resource_type?: 'vm' | 'container';
  host_name: string;
  manage_ip: string;
  service_ip: string;
  manage_ipv6?: string;
  service_ipv6?: string;
  is_xc?: string;
  sub_system_name?: string;
  cluster?: string;
  images?: string;
  raw_system_name?: string;
  belong_host_name?: string;
  setmeal?: string;
  site_name?: string;
  area_name?: string;
  app_user?: string;
  apl?: string;
  aps?: string;
  gmt_create?: string;
  owner_system_id?: string | null;
  owner_system_name?: string;
  allocation_mode: 'exclusive' | 'shared';
  shared_system_ids?: string[];
  can_share?: boolean;
  can_delete?: boolean;
  status: 'active' | 'missing_suspected' | 'retired';
  allocated_to?: ArchAllocationRef[];
  allocated_systems?: Array<{ id: string; name: string }>;
  reference_count?: number;
  is_allocated?: boolean;
  extra_attrs?: Record<string, any>;
}

export interface ArchMiddleware {
  id: string;
  mw_type: string;
  category: string;
  category_label: string;
  name: string;
  display_name: string;
  endpoints: string[];
  endpoints_v6?: string[];
  architecture: string;
  setmeal: string;
  cpu_arch?: string;
  version?: string;
  disk_size_gb?: string;
  disk_type?: string;
  is_xc?: string;
  site_name?: string;
  area_name?: string;
  owner_name?: string;
  child_system_name?: string;
  raw_system_name?: string;
  health_status?: string;
  gmt_create?: string;
  owner_system_id?: string | null;
  owner_system_name?: string;
  allocation_mode: 'exclusive' | 'shared';
  shared_system_ids?: string[];
  can_share?: boolean;
  can_delete?: boolean;
  status: 'active' | 'missing_suspected' | 'retired';
  allocated_to?: ArchAllocationRef[];
  allocated_systems?: Array<{ id: string; name: string }>;
  reference_count?: number;
  is_allocated?: boolean;
  extra_attrs?: Record<string, any>;
}

export interface ArchStorage {
  id: string;
  storage_type: string;
  nfs_direct_name: string;
  local_dir: string;
  nfs_size: string;
  nfs_data_size: string;
  mount_hosts: Array<{ host_name: string; service_ip: string; manage_ip: string }>;
  owner_system_id?: string | null;
  owner_system_name?: string;
  allocation_mode: 'exclusive' | 'shared';
  shared_system_ids?: string[];
  can_share?: boolean;
  can_delete?: boolean;
  status: 'active' | 'missing_suspected' | 'retired';
  allocated_to?: ArchAllocationRef[];
  allocated_systems?: Array<{ id: string; name: string }>;
  reference_count?: number;
  is_allocated?: boolean;
  extra_attrs?: Record<string, any>;
}


export interface ArchExternalSystem {
  id: string;
  owner_system_id: string;
  owner_system_name?: string;
  peer_system_name: string;
  direction: 'downstream' | 'upstream' | 'bidirectional';
  peer_ips: string[];
  peer_ports: string[];
  allocation_mode: 'exclusive' | 'shared';
  shared_system_ids?: string[];
  can_share?: boolean;
  can_edit?: boolean;
  can_delete?: boolean;
  status: 'active' | 'missing_suspected' | 'retired';
  allocated_to?: ArchAllocationRef[];
  allocated_systems?: Array<{ id: string; name: string }>;
  is_allocated?: boolean;
}

export type ArchNodeType =
  | 'external_source'
  | 'domain'
  | 'load_balancer'
  | 'service'
  | 'host_container'
  | 'datacenter'
  | 'middleware_layer'
  | 'external_layer'
  | 'middleware'
  | 'storage'
  | 'external';

export type ArchDatacenterRole = 'primary' | 'active_active' | 'local_dr' | 'remote_dr';
export type ArchExternalSourceKind = 'app' | 'institution' | 'industry' | 'custom';
export type ArchEdgeLinkScope = 'internal' | 'external' | 'cross_center';
export type ArchCrossCenterKind = 'traffic' | 'replication' | 'failover';

export interface ArchGraphNode {
  id: string;
  type: ArchNodeType;
  position: { x: number; y: number };
  parentId?: string;
  width?: number;
  height?: number;
  style?: Record<string, any>;
  zIndex?: number;
  selected?: boolean;
  measured?: { width?: number; height?: number };
  data: Record<string, any>;
}

export type ArchEdgeLineStyle = 'solid' | 'dashed' | 'dotted';
export type ArchRoutingMode = 'orthogonal' | 'bezier';
export type ArchFlowMode = 'static' | 'flowing';

export interface ArchGraphEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
  // Visual overrides only. The original ports and bend remain part of the authored edge.
  layoutRoute?: { sourceHandle: string; targetHandle: string; resetBend?: boolean };
  type?: string;
  label?: string;
  selected?: boolean;
  data?: {
    protocol?: string;
    port?: string;
    direction?: string;
    note?: string;
    source_kind?: string;
    order?: number | null;
    strokeWidth?: number;
    lineStyle?: ArchEdgeLineStyle;
    opacity?: number;
    bendOffset?: number;
    linkScope?: 'auto' | 'cross_center';
    crossCenterKind?: ArchCrossCenterKind;
    _linkScope?: ArchEdgeLinkScope;
    _highlightState?: 'highlighted' | 'dimmed';
    _routingMode?: ArchRoutingMode;
    _flowPhase?: 'active' | 'passed' | 'waiting';
    _flowCycle?: number;
  };
}

export interface ArchGraphData {
  nodes: ArchGraphNode[];
  edges: ArchGraphEdge[];
}

export interface ArchLinkedServiceBrief {
  id: string;
  label: string;
  bound_host_count?: number;
  ips?: string[];
  missing?: boolean;
}

export interface ArchLinkedSystemResolved {
  id: string;
  code: string;
  name: string;
  source: 'published' | 'draft';
  published_version: number;
  missing?: boolean;
  services: ArchLinkedServiceBrief[];
}

export interface ArchSystemServicesResponse {
  system_id: string;
  system_code: string;
  system_name: string;
  source: 'published' | 'draft';
  published_version: number;
  services: ArchLinkedServiceBrief[];
}

export interface ArchLinkableSystem {
  id: string;
  code: string;
  name: string;
  aliases?: string[];
  published_version: number;
}

export interface ArchSystem {
  id: string;
  code: string;
  name: string;
  description: string;
  owner_username: string;
  collaborators: string[];
  aliases?: string[];
  draft_revision: number;
  published_version: number;
  has_unpublished_changes: boolean;
  can_edit: boolean;
  pending_release_count?: number;
  latest_pending_release?: ArchReleaseTaskBrief | null;
  stats?: {
    node_count?: number;
    edge_count?: number;
    host_count?: number;
    container_count?: number;
    middleware_count?: number;
    external_count?: number;
    missing_count?: number;
  };
  created_at: string;
  updated_at: string;
}

export interface ArchPoolResponse {
  hosts: ArchHost[];
  containers?: ArchHost[];
  middlewares: ArchMiddleware[];
  storages: ArchStorage[];
  externals: ArchExternalSystem[];
  filtered_counts?: {
    hosts: number;
    containers?: number;
    middlewares: number;
    storages: number;
    externals: number;
  };
  pagination?: {
    kind: 'hosts' | 'containers' | 'middlewares' | 'storages' | 'externals' | null;
    page: number;
    page_size: number;
    total: number;
    total_pages: number;
  };
  summary: {
    host_total: number;
    host_shared?: number;
    host_available: number;
    container_total?: number;
    container_shared?: number;
    container_available?: number;
    mw_total: number;
    mw_shared: number;
    mw_available: number;
    storage_total: number;
    external_total: number;
    external_available: number;
    missing_count: number;
  };
}

export interface ArchImportPreview {
  system_id: string;
  system_name: string;
  mode: string;
  non_empty_sheets: string[];
  warnings: string[];
  hosts: { created: any[]; updated: any[]; unchanged_count: number; missing_suspected: any[] };
  middlewares: { created: any[]; updated: any[]; unchanged_count: number; missing_suspected: any[] };
  storages: { created: any[]; updated: any[]; unchanged_count: number; missing_suspected: any[] };
  externals?: { created: any[]; updated: any[]; unchanged_count: number; missing_suspected: any[] };
  summary: { created: number; updated: number; unchanged: number; missing_suspected: number };
}

export interface ArchDiagramVersion {
  id: string;
  system_id: string;
  version_no: number;
  release_batch: string;
  summary: string;
  diff_summary: Record<string, number>;
  published_by: string;
  published_at: string;
  node_count?: number;
  edge_count?: number;
  snapshot_graph?: ArchGraphData;
}

export interface ArchGraphDiff {
  system_id: string;
  from_version: number;
  to_version: number;
  base_graph: ArchGraphData;
  target_graph: ArchGraphData;
  diff: {
    added_nodes: Array<{ id: string; type: string; label: string }>;
    removed_nodes: Array<{ id: string; type: string; label: string }>;
    modified_nodes: Array<{ id: string; type: string; label: string; added_host_ids: string[]; removed_host_ids: string[] }>;
    added_edges: Array<{ id: string; source: string; target: string; label: string }>;
    removed_edges: Array<{ id: string; source: string; target: string; label: string }>;
    modified_edges: Array<{ id: string; source: string; target: string }>;
    summary: Record<string, number>;
  };
}

export type ArchReleaseImpactLevel = 'high' | 'medium' | 'low' | 'unknown';
export type ArchReleaseTaskStatus = 'pending' | 'in_update' | 'updated' | 'confirmed_no_change';
export type ArchReleaseMailStatus = 'pending' | 'sent' | 'failed' | 'missing_email' | 'skipped';

export interface ArchReleaseTaskBrief {
  id: string;
  week_key: string;
  excel_system_name: string;
  release_date: string;
  status: ArchReleaseTaskStatus;
  owner_names: string[];
  llm_summary: string;
  llm_impact_level: ArchReleaseImpactLevel;
  llm_reasons: string[];
  llm_suggested_checks: string[];
  item_count: number;
}

export interface ArchReleaseRawItem {
  row_no: number;
  req_name: string;
  req_code: string;
  owner_names: string[];
  system_name: string;
  change_summary: string;
  dev_points: string;
  version_status: string;
  modules_dp: string;
  release_date: string;
}

export interface ArchReleaseTask extends ArchReleaseTaskBrief {
  batch_id: string | null;
  normalized_system_name: string;
  matched_system_id: string | null;
  matched_system: {
    id: string;
    code: string;
    name: string;
    published_version: number;
  } | null;
  match_source: string;
  owner_emails: string[];
  owner_usernames: string[];
  raw_items: ArchReleaseRawItem[];
  mail_status: ArchReleaseMailStatus;
  mail_sent_at: string;
  mail_error: string;
  confirmed_by: string;
  confirmed_at: string;
  confirm_note: string;
  published_version_no: number | null;
  is_task_owner: boolean;
  created_at: string;
  updated_at: string;
}

export interface ArchReleaseTaskDetailResponse {
  task: ArchReleaseTask;
  can_bind_or_create: boolean;
  can_confirm: boolean;
  candidate_systems: Array<{
    id: string;
    code: string;
    name: string;
    aliases: string[];
    published_version: number;
  }>;
}

export interface ArchReleaseBatch {
  id: string;
  week_key: string;
  week_start: string;
  week_end: string;
  source: 'wps_scheduled' | 'wps_manual_trigger' | 'manual_upload' | string;
  file_name: string;
  file_sha256: string;
  sheet_name: string;
  total_rows: number;
  matched_system_count: number;
  mail_sent_count: number;
  status: 'running' | 'success' | 'partial' | 'failed' | string;
  error_code: string;
  error_message: string;
  triggered_by: string;
  created_at: string;
  finished_at: string;
}

export interface ArchOwnerDirectoryItem {
  name: string;
  email: string;
  username: string;
}

export interface ArchWpsFetcherStatus {
  configured: boolean;
  reachable: boolean;
  browser_ready: boolean;
  status: 'ready' | 'unconfigured' | 'degraded' | 'unreachable';
  detail: string;
}

export interface ArchReleaseSyncConfig {
  enabled: boolean;
  wps_doc_url: string;
  sso_username: string;
  has_password: boolean;
  export_steps: string;
  ignore_https_errors: boolean;
  login_url_keywords: string[];
  username_selector: string;
  password_selector: string;
  submit_selector: string;
  schedule_weekday: number;
  schedule_time: string;
  timezone: string;
  platform_public_url: string;
  sheet_name: string;
  excluded_statuses: string[];
  ldap_department_keyword: string;
  ldap_bind_username: string;
  has_ldap_password?: boolean;
  owner_directory: ArchOwnerDirectoryItem[];
  admin_alert_emails: string[];
  last_sync_at: string;
  last_sync_status: string;
  last_sync_error: string;
  fetcher_status?: ArchWpsFetcherStatus;
}

export interface CapabilityGuardrail {
  id: string;
  title: string;
  desc: string;
}

export interface QuickTryPromptItem {
  id: string;
  title: string;
  desc: string;
  prompt: string;
  badge: string;
  auto_send: boolean;
  module_id: string;
}

export interface CapabilitySampleItem {
  label: string;
  meta: string;
  route: string | null;
  kind?: 'readonly' | 'mutation';
  action_access?: 'readonly' | 'approval_ready' | 'no_permission';
  action_id?: string;
  description?: string;
  params?: string[];
}

export interface CapabilityPromptItem {
  label: string;
  prompt: string;
  auto_send: boolean;
  readonly: boolean;
}

export interface CapabilityModuleStats {
  primary_label: string;
  primary_count: number;
  details: string[];
}

export interface CapabilityModuleItem {
  id: string;
  domain: string | null;
  name: string;
  subtitle: string;
  tier: 'everyday' | 'advanced';
  mode: 'chat' | 'workspace' | 'hybrid';
  route: string;
  route_label: string;
  safety_tag: string;
  accessible: boolean;
  access_level: 'none' | 'readonly' | 'write' | 'admin';
  access_summary?: string;
  granted_permissions: string[];
  required_permissions: string[];
  contact_hint: string;
  highlights: string[];
  stats: CapabilityModuleStats | null;
  samples: CapabilitySampleItem[];
  prompts: CapabilityPromptItem[];
}

export type GuideStepId = 'try_chat' | 'visit_capabilities' | 'open_workspace';

export interface OnboardingStatus {
  is_first_time: boolean;
  show_quick_guide: boolean;
  show_explore_cards: boolean;
  total_turns: number;
  explore_graduation_turns: number;
  completed_guide_steps?: GuideStepId[];
  all_guide_steps_completed?: boolean;
  quick_guide_dismissed: boolean;
  explore_graduated: boolean;
  session_count: number;
  used_domains: string[];
}

export interface CapabilitiesOverviewResponse {
  onboarding: OnboardingStatus;
  guardrails: CapabilityGuardrail[];
  quick_try_prompts: QuickTryPromptItem[];
  modules: CapabilityModuleItem[];
}
