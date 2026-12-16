export interface ReportUser {
  username?: string | null;
  name?: string | null;
  url?: string | null;
}

export interface ReportAttachment {
  id: number | string;
  file_name?: string | null;
  expiring_url?: string | null;
  file_size?: number | null;
  type?: string | null;
}

export interface ReportSummary {
  category?: string | null;
  content?: string | null;
  updated_at?: string | null;
  attachments?: ReportAttachment[] | null;
  user?: ReportUser | null;
}

export interface ReportSeverity {
  rating?: string | null;
  score?: number | null;
  author_type?: string | null;
  metrics?: Record<string, string> | null;
}

export interface ReportJson {
  id: number;
  url?: string | null;
  title?: string | null;
  state?: string | null;
  substate?: string | null;
  readable_substate?: string | null;
  severity_rating?: string | null;
  created_at?: string | null;
  submitted_at?: string | null;
  disclosed_at?: string | null;
  reporter?: ReportUser | null;
  team?: {
    handle?: string | null;
    url?: string | null;
    profile?: { name?: string | null } | null;
  } | null;
  visibility?: string | null;
  public?: boolean | null;
  cve_ids?: string[] | null;
  vulnerability_information?: string | null;
  bounty_amount?: string | null;
  formatted_bounty?: string | null;
  weakness?: { id?: number; name?: string | null } | null;
  original_report_id?: number | null;
  original_report_url?: string | null;
  attachments?: ReportAttachment[] | null;
  vote_count?: number | null;
  severity?: ReportSeverity | null;
  structured_scope?: {
    asset_type?: string | null;
    asset_identifier?: string | null;
    max_severity?: string | null;
  } | null;
  summaries?: ReportSummary[] | null;
  has_collaborators?: boolean | null;
}

export interface Actor {
  __typename?: string;
  username?: string | null;
  name?: string | null;
  handle?: string | null;
}

export interface ActivityAttachment {
  _id: string;
  file_name?: string | null;
  content_type?: string | null;
  expiring_url?: string | null;
  file_size?: number | null;
}

export interface SeverityRef {
  rating?: string | null;
  score?: number | null;
}

export interface Activity {
  __typename: string;
  _id: string;
  message?: string | null;
  created_at?: string | null;
  internal?: boolean | null;
  actor?: Actor | null;
  attachments?: ActivityAttachment[] | null;
  bounty?: {
    amount?: string | null;
    bonus_amount?: string | null;
    awarded_amount?: string | null;
    awarded_bonus_amount?: string | null;
    awarded_currency?: string | null;
  } | null;
  bounty_amount?: string | null;
  bonus_amount?: string | null;
  old_severity?: SeverityRef | null;
  new_severity?: SeverityRef | null;
  original_report_id?: number | string | null;
  old_title?: string | null;
  new_title?: string | null;
  cve_ids?: string[] | null;
  reference?: string | null;
  reference_url?: string | null;
  old_scope?: { asset_identifier?: string | null } | null;
  new_scope?: { asset_identifier?: string | null } | null;
  old_weakness?: { name?: string | null } | null;
  new_weakness?: { name?: string | null } | null;
  assigned_user?: { username?: string | null } | null;
  assigned_group?: { name?: string | null } | null;
}

export interface FullReport {
  report: ReportJson;
  activities: Activity[];
  activitiesTotal?: number;
  fetchedAt?: string;
}

export interface HacktivityItem {
  id: string;
  title: string;
  url: string;
  severity: string | null;
  bounty: number | null;
  currency: string | null;
  disclosedAt: string | null;
  weakness: string | null;
  reporter: string | null;
}
