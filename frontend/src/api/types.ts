// Response shapes of the data API (docs/api.md). Money is integer paise; times are UTC ISO.

export type Role =
  | 'spend'
  | 'card_bill_counted'
  | 'refund'
  | 'payback'
  | 'income'
  | 'self_transfer'
  | 'card_bill_excluded'
  | 'fd_move'
  | 'investment'
  | 'duplicate'
  | 'ignored'
  | 'uncertain'

export type Basis = 'engine' | 'owner'

export interface CategoryAmount {
  slug: string
  name: string
  amount_paise: number
}

export interface Summary {
  month: string
  spent_paise: number
  paid_back_paise: number
  to_confirm: { amount_paise: number; senders: number }
  net_paise: number
  income_paise: number
  categories: CategoryAmount[]
  counts: { uncategorised_spend: number; senders_to_confirm: number; not_counted_yet: number }
  stale: boolean
  last_recompute_utc: string | null
  /** The month before: up to the same IST day for the current month (whole: false), else whole. */
  previous: { month: string; whole: boolean; spent_paise: number; categories: CategoryAmount[] }
  /** 5B-1 (D-136): investments you confirmed (outside Spent unless the setting counts them),
   *  ones still asked about (in Spent), and the setting. Absent in an older phone copy. */
  invested_paise?: number
  invested_to_confirm_paise?: number
  investments_in_spent?: boolean
}

export interface Txn {
  id: number
  time_utc: string
  /** True when the source template had no explicit clock time (date-only SMS or statement). */
  time_inferred?: boolean
  amount_paise: number
  direction: 'debit' | 'credit'
  display_name: string | null
  /** Under a person's name (D-096): the identifier this row came from, as the bank wrote it
   *  (a name or a UPI ID); null when it is the name shown. Absent before 4E. */
  identifier?: string | null
  /** Who the money went to or came from (p_ party, s_ sender); null with no counterparty text. */
  person_id: string | null
  role: Role
  /** owner: the owner decided the role. A payback with basis engine is to confirm. */
  role_basis: Basis
  category: string
  category_name: string
  category_basis: Basis
  label: { id: number; name: string } | null
  /** Read by the generic parser, for a bank with no parser of its own yet (D-101). */
  generic?: boolean
  /** Read from the bank statement (4Z, D-120). */
  statement?: boolean
  /** Added manually by the owner (UpgradePhase 2). */
  manual?: boolean
  /** The category is a guess from the name (D-119): "Guessed from the name". */
  category_guessed?: boolean
  /** A generic row the owner has not checked yet: "Looks right" or "Not a payment". */
  check?: boolean
  /** The "Investment" tag (D-136): confirmed by you, or suggested (to confirm). */
  investment?: 'confirmed' | 'suggested' | null
}

export interface Category {
  slug: string
  name: string
}

export interface LabelSummary {
  id: number
  name: string
  transactions: number
  spent_paise: number
  paid_back_paise: number
  to_confirm_paise: number
  net_paise: number
}

export interface LabelView extends LabelSummary {
  categories: CategoryAmount[]
}

export interface Sender {
  id: string
  display_name: string | null
  total_paise: number
  count: number
  role: 'payback' | 'uncertain' | 'income' | 'ignored'
  basis: Basis
  status: SenderStatus
  last_time_utc: string
  /** The label of a confirmed income sender. */
  income_label: string | null
  /** The person (as Txn.person_id) and a transaction to name or join them by (4E). */
  person_id?: string | null
  txn_id?: number
}

/** A person's answer: Friend, Family (income), Ignore, or none yet (to confirm). */
export type PersonRole = 'friend' | 'income' | 'ignore' | 'none'

/** Someone the owner can name or join (D-096): one party, or one identifier on its own. */
export interface Person {
  key: string
  name: string | null
  /** The owner gave the name. */
  named: boolean
  /** A transaction of this person, to act on. */
  txn_id: number
  /** null: no money came from them. */
  role: PersonRole | null
  /** It's me or Investments (D-117, D-118); null or absent: neither. */
  kind?: PartyKind | null
  /** Newest first: the names or UPI IDs the bank used, each with one of its transactions. */
  identifiers: { name: string | null; txn_id: number; from_file: boolean }[]
}

/** left: the owner chose Leave as is (D-156); not asked, nothing counted differently. */
export type SenderStatus = 'to_confirm' | 'confirmed' | 'ignored' | 'left'

export interface WriteResult<R> {
  result: R
  recompute: { status: string; run: number | null }
}

export type SenderAnswer =
  | { answer: 'friend' }
  | { answer: 'income'; label: string }
  | { answer: 'ignore' }

// The snapshot (GET /api/v1/sync/snapshot, D-088): every figure the app shows, worked out by
// the server. The app filters, sorts and searches it; it never adds up money.

export const SCHEMA_VERSION = 1

export interface Merchant {
  name: string
  total_paise: number
  count: number
}

export type PartyKind = 'self' | 'investment'

/** A person the engine thinks may be the owner, or an investment: only a question. */
export interface Suggestion {
  kind: PartyKind
  key: string
  txn_id: number
  name: string | null
  count: number
  /** The newest payment it is about (5B-1: To-do is newest first). */
  last_time_utc?: string
}

/** A payback and the payment it pays back (D-134): linked when it is the one payment to that
 *  person before it, else a candidate. Display only: no total depends on it. */
export interface PaybackLink {
  debit: number
  credit: number
  status: 'linked' | 'candidate'
}

/** The owner's settings (D-136, D-173). */
export interface Settings {
  count_investments_in_spent: boolean
  upi_vpa?: string | null
}

/** One friend's owed share in a single-player bill split (UpgradePhase 3, D-173). */
export interface SplitShare {
  id: number
  party_id: number | null
  person_id: string | null
  participant_name: string
  share_paise: number
  settled_paise: number
  pending_paise: number
  settled_txn_id: number | null
  status: 'pending' | 'partial' | 'settled'
}

/** A single-player bill split attached to one debit transaction (UpgradePhase 3, D-173). */
export interface Split {
  id: number
  transaction_id: number
  mode: 'equal' | 'itemized'
  total_paise: number
  owner_share_paise: number
  owed_total_paise: number
  settled_total_paise: number
  pending_paise: number
  note: string | null
  created_at: string | null
  updated_at: string | null
  shares: SplitShare[]
}

/** A possible transfer between two of the owner's accounts, same amount, no shared reference
 *  (D-115). Yes: both legs are a transfer (in no total); No: the pair is dropped. */
export interface Transfer {
  debit: number
  credit: number
  amount_paise: number
  from_bank: string
  to_bank: string
  debit_time_utc: string
  credit_time_utc: string
}

/** One row of the People ledger. Net = Sent - Got back; To confirm never lowers it. */
export interface PersonRow {
  key: string
  name: string
  sent_paise: number
  got_back_paise: number
  to_confirm_paise: number
  net_paise: number
}

/** A ring slice; slug null is "Other", the categories after the biggest ones. */
export interface ChartSlice {
  slug: string | null
  name: string
  amount_paise: number
}

export interface MonthData {
  month: string
  summary: Summary
  /** Against summary.previous: Spent, and each category of this month. */
  changes: { spent_paise: number; categories: Record<string, number> }
  chart: { total_paise: number; slices: ChartSlice[] }
  /** Per category: "Paid to", biggest first. */
  merchants: Record<string, Merchant[]>
  people: PersonRow[]
}

export interface Snapshot {
  schema_version: number
  generated_at: string
  owner_id: string
  engine_versions: Record<string, string>
  /** Every IST month with transactions, oldest first. */
  months: MonthData[]
  /** Newest first. */
  transactions: Txn[]
  todo: {
    senders: Sender[]
    answered: Sender[]
    /** `last_time_utc`: the newest payment (absent in a phone copy from before 4B-2). */
    merchants: (Merchant & { txn_id: number; last_time_utc?: string })[]
    unnamed: number
    /** Moved between your accounts? (D-115). Absent in a phone copy from before 4A. */
    transfers?: Transfer[]
    /** Is this you? Is this an investment? (D-117, D-118). Absent before 4Z. */
    suggestions?: Suggestion[]
    /** Payees left as is (D-156), by person key: which question stopped. Absent before 5G. */
    left?: { person_id: string; category: boolean; sender: boolean }[]
  }
  /** "Your name as banks show it" (D-117). Absent before 4Z. Settings: 5B-1 (D-136). */
  profile?: {
    names: string[]
    accounts?: OwnAccountItem[]
    settings?: Settings
    /** "Your rules" (D-149): parties with a default category. Absent before. */
    rules?: Rule[]
    /** Per-credit Paid back answers (D-149), by transaction id. Absent before. */
    credit_answers?: Record<string, CreditAnswer>
    /** Premium A.2: the payments and the days they span. Absent before. */
    data?: { payments: number; first_utc: string | null; last_utc: string | null }
  }
  /** Payback links (D-134). Absent before 5B-1. */
  paybacks?: PaybackLink[]
  /** Single-player bill splits (UpgradePhase 3, D-173). Absent before Phase 3. */
  splits?: Split[]
  /** Bills, return windows & warranties (UpgradePhase 4, D-179). Absent before Phase 4. */
  attachments?: Attachment[]
  /** Phones that upload bank SMS (5A, D-122). Absent before 5A. */
  devices?: Device[]
  /** When the newest SMS the server has arrived: where a first scan starts (5A). */
  sms?: { newest_utc: string | null }
  /** This login (5C, D-129). Absent before 5C. */
  account?: { role: 'admin' | 'member'; email: string | null; since_utc?: string | null }
  /** The admin only (5C, D-128): the invites they made and everyone who uses Flash. */
  admin?: { invites: InviteItem[]; members: Member[] }
  labels: LabelView[]
  categories: Category[]
  /** Everyone to name or join (4E); absent in a phone copy from before. */
  people?: Person[]
}

/** Own bank account or credit card managed in-app (UpgradePhase 2). */
export interface OwnAccountItem {
  id: number
  label: string
  bank: string | null
  kind: 'bank_account' | 'credit_card' | 'wallet' | 'fd'
  last4: string[]
  source: string
}

/** Bill/receipt/warranty metadata (UpgradePhase 4, D-179). */
export interface AttachmentLineItem {
  name: string
  qty: number
  amount_paise: number
}

export interface Attachment {
  id: number
  transaction_id: number
  label: string
  merchant_note: string | null
  return_until_date: string | null
  warranty_until_date: string | null
  local_ref_key?: string | null
  has_local_file?: boolean
  line_items?: AttachmentLineItem[]
  has_file: boolean
  mime_type: string | null
  size_bytes: number | null
  created_at: string | null
  updated_at: string | null
}

/** "All payments to <name>" / "This + upcoming" (D-149, D-193): a party's default category. */
export interface Rule {
  party_id: number
  name: string
  category: string
  category_name: string
  payments: number
  /** When set, the rule applies only to payments on or after this UTC timestamp (`scope: 'future'`). */
  since_utc?: string | null
}

export type CreditAnswer = 'paid_back' | 'not_paid_back' | 'income'

/** A phone that uploads bank SMS (D-122). Never its token. */
export interface Device {
  device_id: string
  name: string
  created_utc: string | null
  last_seen_utc: string | null
  /** Set: its token no longer works. */
  revoked_utc: string | null
}

/** An invite (D-128); never its code. */
export interface InviteItem {
  id: number
  created_utc: string | null
  expires_utc: string | null
  used_utc: string | null
  revoked_utc: string | null
}

/** Someone who uses Flash, for the admin: counts only, never their data. */
export interface Member {
  email: string | null
  role: 'admin' | 'member'
  joined_utc: string | null
  last_seen_utc: string | null
  transactions: number
  phones: number
}

export type SnapshotAnswer = { status: 200; etag: string; snapshot: Snapshot; bytes: number } | { status: 304 }

/** GET /analytics (premium B, D-148): a range of IST months, every number from the server.
 *  Shares are basis points (1/100 of a per cent). */
export interface Analytics {
  start: string
  end: string
  months: { month: string; spent_paise: number; invested_paise: number; paid_back_paise: number; net_paise: number; income_paise: number; to_confirm_paise: number }[]
  /** Biggest first; `months[i]` is Spent in that category in the range's i-th month. */
  categories: { slug: string; name: string; total_paise: number; share_bp: number; months: number[] }[]
  /** The last month against the one before; null for a one-month range. */
  moves: { from: string; to: string; up: Move[]; down: Move[] } | null
  merchants: { name: string; total_paise: number; count: number; share_bp: number }[]
  people: { key: string; name: string; sent_paise: number; got_back_paise: number; to_confirm_paise: number; net_paise: number; count: number; share_bp: number }[]
  stats: {
    days: number
    per_day_paise: number
    payments: number
    biggest: { id: number; name: string; amount_paise: number; time_utc: string } | null
    busiest_weekday: { day: string; count: number } | null
    ways_bp: { upi: number; card: number; other: number }
    regular: { name: string; months: number; total_paise: number }[]
    waiting: { count: number; amount_paise: number }
  }
}

export interface Move {
  slug: string
  name: string
  from_paise: number
  to_paise: number
  change_paise: number
}

export type AnalyticsAnswer = { status: 200; etag: string; analytics: Analytics } | { status: 304 }
