// Browser APIs used by the classic service worker and the page-world integrations.
declare function importScripts(...urls: string[]): void;
declare var module: { exports: unknown } | undefined;

interface Window {
  __crrHook?: boolean;
  __crrQuality?: boolean;
  webpackChunk_N_E?: unknown[];
  shaka?: { Player?: { prototype: Record<string, unknown> } };
  bitmovin?: { player?: { Player?: { prototype: Record<string, unknown> } } };
}
