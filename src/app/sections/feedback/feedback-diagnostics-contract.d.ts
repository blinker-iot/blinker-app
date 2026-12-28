export type FeedbackRoute = 'home' | 'profile' | 'device' | 'device-settings' | 'settings' | 'timer' | 'feedback' | 'login' | 'provisioning' | 'console' | 'ai' | 'other';
export interface FeedbackDiagnosticEvent {
  readonly sequence: number; readonly at: string;
  readonly kind: 'http' | 'runtime' | 'lifecycle' | 'feedback' | 'ai';
  readonly code: string; readonly route: FeedbackRoute;
  readonly endpoint: string | null; readonly method: string | null;
  readonly status: number | null; readonly durationMs: number | null;
  readonly errorName: string | null; readonly asset: string | null;
  readonly line: number | null; readonly column: number | null;
}
export interface FeedbackScreen {
  readonly width: number; readonly height: number;
  readonly pixelWidth: number | null; readonly pixelHeight: number | null;
  readonly insetTop: number; readonly insetRight: number;
  readonly insetBottom: number; readonly insetLeft: number;
}
export interface FeedbackDiagnosticSnapshot {
  readonly schema: 'app-feedback-diagnostics/2'; readonly capturedAt: string;
  readonly appVersion: string; readonly appBuild: string; readonly native: boolean;
  readonly platform: 'android' | 'ios' | 'web';
  readonly os: 'Android' | 'iOS' | 'Windows' | 'macOS' | 'other'; readonly osVersion: string;
  readonly browser: 'Chrome' | 'Safari' | 'other'; readonly browserMajor: number | null;
  readonly language: 'zh' | 'en' | 'other'; readonly route: FeedbackRoute;
  readonly online: boolean | null; readonly visibility: 'visible' | 'hidden' | 'unknown';
  readonly viewport: Readonly<{ width: number; height: number; pixelRatio: number; screen?: FeedbackScreen }>;
  readonly windowMinutes: 15; readonly maxEvents: 100; readonly truncated: boolean;
  readonly events: readonly FeedbackDiagnosticEvent[];
}
export const MAX_BYTES: number;
export const MAX_EVENTS: number;
export const WINDOW_MS: number;
export const ROUTES: readonly string[];
export const ENDPOINTS: readonly string[];
export const METHODS: readonly string[];
export const ERROR_NAMES: readonly string[];
export const CODES: Readonly<Record<string, readonly string[]>>;
export function validateFeedbackDiagnosticSnapshot(input: unknown): FeedbackDiagnosticSnapshot;
export function renderFeedbackDiagnosticSnapshot(input: FeedbackDiagnosticSnapshot): string;
export function parseFeedbackDiagnosticText(input: string): FeedbackDiagnosticSnapshot;
