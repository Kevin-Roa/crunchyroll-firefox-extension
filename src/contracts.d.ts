type EpisodeContext = { title: string; episode: number | null; season: number | null; seriesId: string | null };
type Tracker = 'mal' | 'anilist';
type CommentSort = 'top' | 'new' | 'old' | 'controversial';
type DiscussionSource = 'reddit' | 'archive';
type Settings = typeof CRR_SETTINGS.DEFAULTS;
type StorageChanges = Record<string, browser.storage.StorageChange>;
type TrackerAccounts = Record<Tracker, { configured: boolean; connected: boolean; user: string | null }>;
type PlayerSnapshot = { available: number[]; active: number | null; quality: string; rate: number };
type AuthToken = { access_token: string; refresh_token?: string; expires_at?: number; user?: string | null };

type TrackerStatus = {
  status: string;
  num_episodes_watched?: number;
  progress?: number;
  is_rewatching?: boolean;
  score?: number;
  repeat?: number;
};
type TrackerMapping = { malId?: number; alId?: number; title: string; offset: number; confirmed: boolean; fromMal?: number; numEpisodes?: number; picture?: string; url?: string };
type TrackerLookup =
  | { state: 'ok'; mapping: TrackerMapping; status: TrackerStatus | null; key: string; score: number }
  | { state: 'unconfigured' | 'disconnected' | 'nomatch'; key?: string };
type TrackerCandidate = { id: number; title: string; picture?: string; year?: number; numEpisodes?: number; mediaType?: string; score?: number };
type TrackerResult = {
  tracker?: Tracker;
  state: string;
  title?: string;
  reason?: string;
  episode?: number;
  total?: number;
  status?: string;
  score?: number;
  results?: TrackerResult[];
};
type DiscussionPost = {
  id: string; title: string; author: string; permalink: string; created: number;
  html?: string; score: number; numComments: number; flair?: string; ep?: number | null; season?: number | null;
};
type DiscussionComment = {
  kind: 'c'; id: string; author: string; html: string; score: number; scoreHidden: boolean;
  isSubmitter: boolean; distinguished?: string; stickied: boolean; flair?: string; permalink?: string; created: number; replies: DiscussionNode[];
};
type DiscussionMore = { kind: 'more'; id: string; children: string[]; parentId: string; count: number };
type DiscussionNode = DiscussionComment | DiscussionMore;
type DiscussionSearch = { bestId: string | null; exact: DiscussionPost[]; otherEps: DiscussionPost[]; other: DiscussionPost[]; source: DiscussionSource };
type DiscussionThread = { post: DiscussionPost; comments: DiscussionNode[]; source: DiscussionSource };
type DiscussionReplies = { nodes: DiscussionNode[]; remaining: string[] };

type DomAttribute = string | number | boolean | null | undefined;
type DomProps = { [name: string]: DomAttribute | ((event: never) => void) };
type DomChild = Node | string | number | boolean | null | undefined;

type TrackerPrefix = 'mal' | 'al';
type TrackerEpisodeRequest =
  | { type: 'mal-lookup' | 'al-lookup' | 'mal-update' | 'al-update'; info: EpisodeContext }
  | { type: 'mal-rate' | 'al-rate'; info: EpisodeContext; score: number }
  | { type: 'mal-search' | 'al-search'; info: EpisodeContext; q: string }
  | { type: 'mal-link-match' | 'al-link-match'; info: EpisodeContext; url: string }
  | { type: 'mal-set-mapping'; info: EpisodeContext; malId: number; title: string; offset: number }
  | { type: 'al-set-mapping'; info: EpisodeContext; alId: number; title: string; offset: number };
type ExtensionRequest = (
  | TrackerEpisodeRequest
  | { type: 'tracker-login' | 'tracker-logout'; tracker: Tracker }
  | { type: 'find-threads'; title: string; episode: number | null; season: number | null }
  | { type: 'get-thread'; id: string; sort: CommentSort }
  | { type: 'more-children'; linkId: string; children: string[]; sort: CommentSort; parentId: string; source: DiscussionSource }
  | { type: 'toast'; result: TrackerResult }
  | { type: 'get-info' | 'player-state' | 'episode-finished' | 'open-options' | 'tracker-status' | 'mal-changed' }
) & { fresh?: boolean; peek?: boolean };
type ExtensionReplies = {
  'mal-lookup': TrackerLookup; 'al-lookup': TrackerLookup;
  'mal-update': TrackerResult; 'al-update': TrackerResult;
  'mal-rate': TrackerResult; 'al-rate': TrackerResult;
  'mal-search': { results: TrackerCandidate[] }; 'al-search': { results: TrackerCandidate[] };
  'mal-link-match': { ok: boolean }; 'al-link-match': { ok: boolean };
  'tracker-login': { ok: boolean }; 'tracker-logout': { ok: boolean };
  'tracker-status': TrackerAccounts; 'find-threads': DiscussionSearch; 'get-thread': DiscussionThread;
  'more-children': DiscussionReplies; 'get-info': EpisodeContext | null; 'player-state': PlayerSnapshot | null;
};
type ExtensionReply<K extends ExtensionRequest['type']> = K extends keyof ExtensionReplies ? ExtensionReplies[K] : Record<string, never>;
