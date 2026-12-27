export type SiteKey = string;

export interface SiteInfo {
  key: SiteKey;
  label: string;
  kinds: TaskKind[];
  media: MediaKind[];
  cookie_domains: string[];
  cookie_required: TaskKind[];
  default_visible: boolean;
  examples: string[];
}

export type OutputFormat = 'folder' | 'cbz' | 'zip';
export type MediaKind = 'photo' | 'animated_gif' | 'video';
export type TaskMode = 'all' | 'range' | 'incremental';
export type AuthMode = 'public' | 'cookie';
export type TaskKind = 'project' | 'album' | 'post' | 'account';
export type TaskStatus =
  'running' | 'pending' | 'cooling_down' | 'paused' | 'completed' | 'failed' | 'cancelled';

export type TaskAction = 'pause' | 'resume' | 'cancel' | 'retry';

export interface AuthStatus {
  authenticated: boolean;
  version: string;
}

export interface ChannelConfig {
  enabled: boolean;
  download_limit_bps: number;
}

export type Channel = 'gallery' | 'files';
export type ChannelFilter = Channel | 'all';
export interface FileChannel extends ChannelConfig {
  concurrency: number;
  allow_http: boolean;
  default_target_subdir: string;
}
export interface ChannelImpact {
  revision: number;
  channels: Record<Channel, { count: number; token: string }>;
}

export interface SettingsData {
  revision?: number;
  confirmations?: Partial<Record<Channel, string>>;
  channels: {
    gallery: ChannelConfig;
    video: ChannelConfig;
    files: FileChannel;
    bt: ChannelConfig;
  };
  download_limit_bps: number;
  min_free_bytes: number;
  max_auto_retries: number;
  cooldown_network_minutes: number;
  request_interval_ms: number;
  item_interval_ms: number;
  output_format: OutputFormat;
  default_target_subdir: string;
}

export interface ChannelRuntimeStatus extends ChannelConfig {
  concurrency: number;
  running: number;
  available: boolean;
  paused: boolean;
  effective_limit_bps: number;
  bytes_per_second: number;
}

export interface SystemStatus {
  sites: SiteInfo[];
  version: string;
  engine_versions: Record<string, string>;
  channels: {
    gallery: ChannelRuntimeStatus;
    video: ChannelRuntimeStatus;
    files: ChannelRuntimeStatus;
    bt: ChannelRuntimeStatus;
  };
  paused: boolean;
  free_bytes: number | null;
  download_limit_bps: number;
  bytes_per_second: number;
  cooldowns: Record<string, number>;
  site_counts?: Record<SiteKey, number>;
}

export interface TaskCounts {
  [state: string]: number | undefined;
  published?: number;
  skipped?: number;
  failed?: number;
  pending?: number;
  downloading?: number;
  downloaded?: number;
  verified?: number;
}

interface TaskCommon {
  id: string;
  batch_id: string;
  created: number;
  updated: number;
  target: string;
  status: TaskStatus;
  phase: string;
  reason: string | null;
  retries: number;
  next_run: number;
  speed: number;
  received: number;
  counts: TaskCounts;
  paths: string[];
}

export interface GallerySummary extends TaskCommon {
  channel: 'gallery';
  engine: 'gallery-dl';
  site: SiteKey;
  url: string;
  kind: TaskKind;
  handle: string | null;
  mode: TaskMode;
  start: number | null;
  end: number | null;
  auth: AuthMode;
  account_id: number | null;
  output: OutputFormat;
  media: MediaKind[];
  pages: number;
  expected_items?: number | null;
  scan_complete?: boolean;
  discovered_items?: number;
  excluded?: Record<string, number>;
}

export interface FileSummary extends TaskCommon {
  channel: 'files';
  engine: 'http-stream';
  kind: 'file';
  source_host: string;
  filename: string | null;
  plaintext: boolean;
  written_bytes: number;
  checkpoint_bytes: number;
  total_bytes: number | null;
  resume_support: 'unknown' | 'supported' | 'unsupported';
  verification: 'pending' | 'matched' | 'calculated' | 'mismatch';
  expected_sha256: string | null;
  sha256: string | null;
  file_revision: number;
}

export type TaskSummary = GallerySummary | FileSummary;

export interface FileInput {
  channel: 'files';
  request_key: string;
  url: string;
  target_subdir?: string;
  filename?: string;
  expected_sha256?: string;
}

export interface FileResult {
  row: number;
  source_host?: string;
  target?: string;
  channel?: 'files';
  plaintext?: boolean;
  status?: TaskStatus;
  error?: string;
  task_id?: string;
  batch_id?: string;
  replayed?: boolean;
}

export interface TaskItemDetail {
  item: string;
  ordinal: number | null;
  kind: string | null;
  published: number | null;
  state: string;
  size: number;
  name: string | null;
  error: string | null;
  page: number | null;
  retries: number;
}

export type TaskDetail = TaskSummary & {
  items: TaskItemDetail[];
};

export interface TaskEventLog {
  id: number;
  at: number;
  code: string;
  item: string | null;
}

export type StatusCounts = Record<TaskStatus, number>;

export interface TaskListResponse {
  total: number;
  status_counts: StatusCounts;
  channel_status_counts: Record<Channel, StatusCounts>;
  items: TaskSummary[];
}

export interface TaskEntryInput {
  request_key?: string;
  url?: string;
  account_id?: number;
  mode?: TaskMode;
  start?: string;
  end?: string;
  timezone?: string;
  media?: MediaKind[];
  auth?: AuthMode;
  target_subdir?: string;
  output_format?: OutputFormat;
}

export interface SubmitRowResult {
  row: number;
  site?: SiteKey;
  kind?: TaskKind;
  mode?: TaskMode;
  auth?: AuthMode;
  handle?: string | null;
  start?: number | null;
  end?: number | null;
  target?: string;
  output?: OutputFormat;
  notice?: 'whole_post' | 'images_only';
  channel?: 'gallery';
  media?: MediaKind[];
  status?: TaskStatus;
  reason?: string | null;
  task_id?: string;
  batch_id?: string;
  replayed?: boolean;
  last_success_until?: number | null;
  error?: string;
}

export interface SubmitResponse {
  batch_id: string | null;
  results: SubmitRowResult[];
}

export interface BatchActionResponse {
  results: Array<{ id: string; status?: TaskStatus; error?: string }>;
}

export interface AccountSource {
  id: number;
  handle: string;
  author: string;
  dir_name?: string | null;
  target: string;
  media: MediaKind[];
  last_success_until: number | null;
  unfinished: number;
  unfinished_task_id: string | null;
  latest_counts: {
    saved: number;
    existing: number;
    failed: number;
  };
}

export interface SiteCredentialSummary {
  site: SiteKey;
  entries: number;
  updated: number;
  invalid: number;
  earliest_expiry: number | null;
  last_verified: number | null;
  affected: number;
  waiting_auth: number;
}

export interface CookieImportResult {
  site: SiteKey;
  affected: number;
  imported: boolean;
}

export interface CookieCheckResult {
  valid_entries: number;
  invalid: boolean;
  local_only: boolean;
}

export type PageId = 'queue' | 'history' | 'credentials' | 'settings';
