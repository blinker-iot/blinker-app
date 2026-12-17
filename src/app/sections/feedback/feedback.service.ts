import { Injectable } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { API } from 'src/app/configs/api.config';
import {
  FeedbackSubmitData,
  FeedbackSubmitResponse,
  FeedbackUploadResponse,
  GatewayHttpError,
} from 'src/app/core/model/response.model';
import { firstValueFrom } from 'rxjs';
import {
  collectFeedbackDiagnostics, collectFeedbackDiagnosticSnapshot, recordFeedbackAction,
  renderFeedbackDiagnosticSnapshot, type FeedbackDiagnosticSnapshot,
} from './feedback-diagnostics';

@Injectable({ providedIn: 'root' })
export class FeedbackDiagnostics {
  readonly collect = collectFeedbackDiagnosticSnapshot;
  readonly legacy = collectFeedbackDiagnostics;
  readonly record = recordFeedbackAction;
  readonly render = renderFeedbackDiagnosticSnapshot;
}

export const FEEDBACK_IMAGE_ACCEPT = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
].join(',');
export const FEEDBACK_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export function getFeedbackImageValidationError(file: Blob): string {
  if (!FEEDBACK_IMAGE_ACCEPT.split(',').includes(file.type.toLowerCase())) {
    return '图片仅支持 JPEG、PNG、GIF 或 WebP 格式';
  }
  if (file.size > FEEDBACK_IMAGE_MAX_BYTES) {
    return '图片大小不能超过 10 MiB';
  }
  return '';
}

export interface GatewayFeedbackRequest {
  title: string;
  content: string;
  label?: string;
  userAgent?: string;
  email?: string;
}

export interface LegacyFeedbackRequest {
  recordType: number;
  content: string;
}

export type FeedbackRequest = GatewayFeedbackRequest | LegacyFeedbackRequest;

export interface FeedbackSubmitOptions {
  diagnosticsSnapshot?: FeedbackDiagnosticSnapshot | null;
  /** The session can change while WebCrypto is computing the receipt hash. */
  isCurrent?: () => boolean;
}
export type FeedbackDiagnosticsStatus = 'CONFIRMED' | 'UNCONFIRMED' | 'NOT_INCLUDED';

export interface FeedbackSubmitResult {
  diagnosticsStatus?: FeedbackDiagnosticsStatus;
  status: 'complete' | 'partial';
  feedbackId?: string | number;
  issueStatus?: string;
}

@Injectable({
  providedIn: 'root'
})
export class FeedbackService {
  constructor(private http: HttpClient, private diagnostics: FeedbackDiagnostics) { }

  async newFeedback(feedback: FeedbackRequest, options?: FeedbackSubmitOptions): Promise<FeedbackSubmitResult> {
    const originalContent = feedback.content.trim();
    const title = 'title' in feedback
      ? feedback.title.trim()
      : this.legacyTitle(originalContent);
    // Existing content contract preserves diagnostics even on older backends.
    const snapshot = options?.diagnosticsSnapshot;
    const diagnostics = snapshot == null ? undefined : this.diagnostics.render(snapshot);
    const content = snapshot === undefined
      ? originalContent + await this.diagnostics.legacy().catch(() => '') : originalContent;
    let expected: { sha: string; bytes: number; events: number } | undefined;
    if (diagnostics !== undefined) {
      let digestTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const bytes = new TextEncoder().encode(diagnostics);
        // Timeout retires this local confirmation attempt; it does not cancel WebCrypto.
        const digest = await Promise.race([
          globalThis.crypto.subtle.digest('SHA-256', bytes),
          new Promise<never>((_, reject) => { digestTimer = setTimeout(() => reject(new Error('Local digest deadline')), 500); }),
        ]);
        expected = { sha: Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join(''),
          bytes: bytes.length, events: snapshot!.events.length };
      } catch { /* Text submission remains available without a local digest. */ }
      finally { clearTimeout(digestTimer); }
    }
    const diagnosticStatus = (data?: FeedbackSubmitData | null): FeedbackDiagnosticsStatus => {
      if (snapshot === null) return 'NOT_INCLUDED';
      return expected && data?.['diagnosticsAccepted'] === true
        && data['diagnosticsSha256'] === expected.sha && data['diagnosticsBytes'] === expected.bytes
        && data['diagnosticsEvents'] === expected.events ? 'CONFIRMED' : 'UNCONFIRMED';
    };
    if (options?.isCurrent && !options.isCurrent()) throw new Error('FEEDBACK_SESSION_CHANGED');
    try {
      const response = await firstValueFrom(
        this.http.post<FeedbackSubmitResponse>(API.FEEDBACK.SUBMIT, {
          title,
          content,
          ...(diagnostics === undefined ? {} : { diagnostics }),
          label: 'label' in feedback ? feedback.label ?? 'other' : 'other',
          userAgent: 'userAgent' in feedback ? feedback.userAgent : undefined,
          email: 'email' in feedback ? feedback.email : undefined,
        })
      );

      if (response.status !== 201) {
        throw new Error(
          'Unexpected feedback response status: ' + response.status
        );
      }

      return { ...this.toResult('complete', response.data), diagnosticsStatus: diagnosticStatus(response.data) };
    } catch (error) {
      const data = this.readErrorData(error);
      if (this.hasFeedbackId(data?.feedbackId)) {
        return { ...this.toResult('partial', data), diagnosticsStatus: diagnosticStatus(data) };
      }
      throw error;
    }
  }

  async uploadImage(file: Blob, filename = 'feedback-image'): Promise<string> {
    const validationError = getFeedbackImageValidationError(file);
    if (validationError) {
      throw new Error(validationError);
    }

    const formData = new FormData();
    formData.append('file', file, file instanceof File ? file.name : filename);
    const response = await firstValueFrom(
      this.http.post<FeedbackUploadResponse>(
        API.FEEDBACK.UPLOAD_IMAGE,
        formData
      )
    );
    const url = response.data?.url?.trim();
    if (!url) {
      throw new Error('Feedback image response is missing data.url');
    }
    return url;
  }

  private readErrorData(error: unknown): FeedbackSubmitData | undefined {
    if (error instanceof GatewayHttpError) {
      return error.data as FeedbackSubmitData | undefined;
    }
    if (error instanceof HttpErrorResponse) {
      return error.error?.data as FeedbackSubmitData | undefined;
    }
    return undefined;
  }

  private hasFeedbackId(value: unknown): value is string | number {
    return (typeof value === 'string' && value.trim().length > 0)
      || (typeof value === 'number' && Number.isFinite(value));
  }

  private toResult(
    status: FeedbackSubmitResult['status'],
    data?: FeedbackSubmitData | null
  ): Omit<FeedbackSubmitResult, 'diagnosticsStatus'> {
    return {
      status,
      feedbackId: data?.feedbackId,
      issueStatus: data?.issueStatus,
    };
  }

  private legacyTitle(content: string): string {
    const firstLine = content.split('\n', 1)[0]?.trim() || '';
    return firstLine.replace(/^标题：/, '').trim() || 'App feedback';
  }
}
